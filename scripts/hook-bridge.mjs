import { readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { liveDesktopInstance } from './desktop-pet.mjs';
import {
  approvalDecisionsDir, desktopPidPath, isApprovalId, isConversationId, pendingApprovalsPath,
  readJson, readUnifiedConfig, removePendingApproval, updateHookState, upsertPendingApproval
} from './runtime-paths.mjs';
import { hookWorkPhase, toolWorkPhase, workPoseMs } from './pose-scheduler.mjs';

const errorMs = 3200;
const doneMs = 6000;
const approvalWait = new Int32Array(new SharedArrayBuffer(4));

function stripPromptTags(value) {
  if (typeof value !== 'string') return '';
  let cleaned = value
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, ' ');
  const userRequestMatch = cleaned.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (userRequestMatch) cleaned = userRequestMatch[1];
  return cleaned.replace(/<\/?(?:USER_REQUEST|ADDITIONAL_METADATA|SYSTEM_MESSAGE)>/gi, ' ');
}

function compactText(value, maxLength = 140) {
  if (typeof value !== 'string') return null;
  const text = stripPromptTags(value).replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return text.length > maxLength ? text.slice(0, maxLength - 1) + '…' : text;
}

export function summarizeToolCall(tool, args) {
  if (!args || typeof args !== 'object') return compactText(tool, 120);
  const direct = args.CommandLine ?? args.command ?? args.cmd ?? args.Path ?? args.path ?? args.filePath ?? args.target_file ?? args.TargetFile ?? args.toolSummary;
  if (typeof direct === 'string' && direct.trim()) return compactText(direct, 240);
  if (Array.isArray(args.edits) && args.edits[0]?.path) return compactText(args.edits.map(item => item.path).join(', '), 240);
  const keys = Object.keys(args).slice(0, 4).join(', ');
  return compactText(keys ? `${tool || 'tool'}(${keys})` : tool, 120);
}

export function isApprovalTool(tool, rawTool, args) {
  const normalized = String(tool || rawTool || '').toLowerCase();
  if (/^(?:run_command|exec|shell|terminal|command_|send_command_input)$/.test(normalized)) return true;
  if (normalized === 'manage_task' && ['kill', 'send_input'].includes(args?.Action)) return true;
  return /^(?:write_file|edit_file|create_file|delete_files?|replace_file_content|multi_replace_file_content|apply_edits|fast_apply_edits|patch)$/.test(normalized);
}

function failed(payload) {
  const exitCode = payload.exitCode ?? payload.exitStatus ?? payload.toolResult?.exitCode;
  return Boolean(payload.error || payload.toolResult?.error ||
    payload.canceled === true || payload.cancelled === true ||
    (exitCode != null && exitCode !== '' && Number.isFinite(Number(exitCode)) && Number(exitCode) !== 0));
}

const contextEvents = new Set(['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse', 'PostInvocation', 'Stop']);

function nextState(payload, previous, now) {
  const event = payload.hookEventName;
  const id = payload.conversationId ?? payload.conversation_id;
  const conversationId = isConversationId(id) ? id : null;
  const eventId = randomUUID();
  const contextActivity = conversationId && contextEvents.has(event)
    ? { conversationId, updatedAt: now, eventId } : previous?.contextActivity;
  const old = previous?.conversationId === conversationId ? previous : null;
  const rawTool = payload.toolCall?.name;
  const tool = typeof rawTool === 'string' && /^[\w.:/-]{1,160}$/.test(rawTool)
    ? rawTool.toLowerCase().replace(/^(?:client:|mcp:[^:]+:|default_api:|cortex_step_type_)+/, '') : null;
  const relevantTool = tool || (event === 'PreToolUse' ? null : old?.tool) || null;
  const previousWork = hookWorkPhase(old);
  const work = relevantTool ? toolWorkPhase(relevantTool)
    : (event !== 'PreToolUse' && previousWork) || 'thinking';
  const stopReason = String(payload.terminationReason || '').toUpperCase()
    .replace(/^EXECUTOR_TERMINATION_REASON_/, '');
  const rawCwd = typeof payload.cwd === 'string' && payload.cwd.trim()
    ? payload.cwd.trim()
    : (Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === 'string' && payload.workspacePaths[0].trim()
      ? payload.workspacePaths[0].trim() : null);
  const cwd = rawCwd || old?.cwd || null;
  const workspace = cwd ? basename(cwd) : (old?.workspace || null);
  const modelName = typeof payload.modelName === 'string' && payload.modelName.trim()
    ? payload.modelName.trim() : (old?.modelName || null);
  const lastPrompt = compactText(payload.lastUserInput, 140) || old?.lastPrompt || null;
  const transcriptPath = typeof payload.transcriptPath === 'string' && payload.transcriptPath.trim()
    ? payload.transcriptPath.trim() : (old?.transcriptPath || null);
  const toolSummary = event === 'PreToolUse' || event === 'PostToolUse'
    ? compactText(summarizeToolCall(relevantTool, payload.toolCall?.args), 120)
    : null;
  const waitingApproval = event === 'PostToolUse' || event === 'Stop' || event === 'SessionStart'
    ? null
    : (old?.waitingApproval?.expiresAt > now ? old.waitingApproval : null);
  const state = {
    conversationId, contextActivity, event, state: 'idle', tool: null, updatedAt: now, eventId,
    cwd, workspace, modelName, lastPrompt, transcriptPath, toolSummary, waitingApproval,
    turnId: old?.turnId ?? null,
    turnStartedAt: old?.turnStartedAt ?? null,
    turnToolCount: old?.turnToolCount ?? 0,
    bubbleEvents: (old?.bubbleEvents ?? []).filter(item => item.until > now).slice(-7),
    until: null, errorUntil: old?.errorUntil > now ? old.errorUntil : null,
    errorTool: old?.errorUntil > now ? old.errorTool : null,
    recoveryUntil: old?.turnId && old.recoveryUntil > now ? old.recoveryUntil : null,
    welcome: false
  };

  const turnId = state.turnId ?? state.eventId;
  const record = (id, start = false) => {
    const eventId = start ? state.eventId + ':start' : state.eventId;
    state.bubbleEvents.push({ id, eventId, until: now + doneMs, ...(start && { turnId }) });
  };
  const start = id => {
    if (!old?.turnId) {
      record(id, true);
      state.turnStartedAt = now;
      state.turnToolCount = 0;
      state.errorUntil = state.errorTool = state.recoveryUntil = null;
    }
  };

  switch (event) {
    case 'SessionStart':
      return { ...state, turnId: null, turnStartedAt: null, turnToolCount: 0, bubbleEvents: [], welcome: true, state: 'wave', until: now + doneMs, errorUntil: null, errorTool: null, recoveryUntil: null };
    case 'PreInvocation':
      start('thinking');
      return { ...state, turnId, state: (old?.turnId && previousWork) || 'thinking', tool: old?.turnId ? old.tool : null };
    case 'PreToolUse':
      start(work);
      return { ...state, turnId, state: work, tool, turnToolCount: state.turnToolCount + 1 };
    case 'PostToolUse':
    case 'PostInvocation': {
      start(work);
      const error = failed(payload);
      if (error) record('error');
      return {
        ...state, turnId, state: work, tool: relevantTool,
        ...(error && {
          state: 'error', resumeState: work, errorUntil: now + errorMs, errorTool: relevantTool,
          recoveryUntil: now + errorMs + workPoseMs
        })
      };
    }
    case 'Stop': {
      if (old?.event === 'Stop' && now - old.updatedAt < doneMs) return null;
      state.lastStopEvent = { id: eventId, at: now, conversationId };
      if (failed(payload) || /ERROR|CANCEL|FAIL|^MAX_|TERMINAL_CUSTOM_HOOK/.test(stopReason)) {
        record('error');
        return { ...state, turnId: null, recoveryUntil: null, state: 'error', resumeState: 'idle', errorUntil: now + errorMs, errorTool: relevantTool };
      }
      const reward = old?.turnId && state.turnToolCount >= 4 ? 'spin'
        : old?.turnId && state.turnStartedAt !== null && now - state.turnStartedAt >= 20_000 ? 'proud' : 'done';
      record(reward);
      return { ...state, turnId: null, recoveryUntil: null, completedTurnId: state.errorUntil ? undefined : old?.turnId,
        state: reward, until: now + doneMs };
    }
    default:
      return null;
  }
}

export function resolveApprovalOutput(decision, reason) {
  if (decision === 'approve') {
    return { decision: 'auto_approve', reason: reason || 'Approved from Gemini-chan desktop pet' };
  }
  if (decision === 'ask') {
    return { decision: 'ask', reason: reason || 'Deferred to Antigravity approval prompt' };
  }
  if (decision === 'deny') {
    return { decision: 'deny', reason: reason || 'Denied from Gemini-chan desktop pet' };
  }
  return null;
}

function setSessionWaitingApproval(conversationId, waitingApproval) {
  const now = Date.now();
  updateHookState(conversationId, previous => {
    if (!previous) return null;
    return { ...previous, waitingApproval, updatedAt: now };
  }, now);
}

function maybeWaitForQuickApproval(payload, now) {
  if (payload.hookEventName !== 'PreToolUse') return null;
  if (process.env.GEMINI_CHAN_DISABLE_APPROVAL_WAIT === '1') return null;
  const rawTool = payload.toolCall?.name;
  const tool = typeof rawTool === 'string' && /^[\w.:/-]{1,160}$/.test(rawTool)
    ? rawTool.toLowerCase().replace(/^(?:client:|mcp:[^:]+:|default_api:|cortex_step_type_)+/, '') : null;
  if (!isApprovalTool(tool, rawTool, payload.toolCall?.args)) return null;
  if (!readUnifiedConfig().quickApproveEnabled) return null;
  if (!liveDesktopInstance(desktopPidPath)) return null;

  const conversationId = payload.conversationId ?? payload.conversation_id;
  const id = isApprovalId(payload.toolCall?.id) ? payload.toolCall.id : randomUUID();
  const requestedTimeout = Number(process.env.GEMINI_CHAN_APPROVAL_TIMEOUT_MS);
  const waitMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0
    ? Math.min(55_000, requestedTimeout) : 55_000;
  const expiresAt = now + waitMs;
  const rawCwd = typeof payload.cwd === 'string' && payload.cwd.trim()
    ? payload.cwd.trim()
    : (Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === 'string' && payload.workspacePaths[0].trim()
      ? payload.workspacePaths[0].trim() : null);
  const summary = summarizeToolCall(tool, payload.toolCall?.args);
  const entry = {
    id,
    conversationId: isConversationId(conversationId) ? conversationId : null,
    tool: tool || rawTool || 'tool',
    summary: summary || tool || 'Tool call',
    cwd: rawCwd,
    workspace: rawCwd ? basename(rawCwd) : null,
    hookPid: process.pid,
    createdAt: now,
    expiresAt
  };
  const decisionPath = join(approvalDecisionsDir, id + '.json');
  upsertPendingApproval(entry, pendingApprovalsPath, now);
  setSessionWaitingApproval(conversationId, { id, tool: entry.tool, summary: entry.summary, expiresAt });

  try {
    for (;;) {
      const decision = readJson(decisionPath);
      if (decision && decision.id === id) {
        return resolveApprovalOutput(decision.decision, decision.reason);
      }
      if (Date.now() >= expiresAt || !liveDesktopInstance(desktopPidPath)) return null;
      Atomics.wait(approvalWait, 0, 0, 100);
    }
  } finally {
    removePendingApproval(id, pendingApprovalsPath, Date.now());
    try { unlinkSync(decisionPath); } catch {}
    setSessionWaitingApproval(conversationId, null);
  }
}

// Observer + optional PreToolUse desktop approval gate.
const isDirectCli = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isDirectCli) {
  try {
    const payload = JSON.parse(readFileSync(0, 'utf8'));
    if (contextEvents.has(payload.hookEventName)) {
      const now = Date.now();
      updateHookState(payload.conversationId ?? payload.conversation_id, previous => nextState(payload, previous, now), now);
      const output = maybeWaitForQuickApproval(payload, now);
      if (output) process.stdout.write(JSON.stringify(output) + '\n');
    }
  } catch {
    // Hooks remain silent even when input is invalid or storage is unavailable.
  }
}
