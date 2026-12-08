import { execFile, spawn } from 'node:child_process';
import { accessSync, closeSync, constants, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, parse } from 'node:path';
import { promisify } from 'node:util';
import { findAppDataDirs } from './context-engine.mjs';
import { leasedWork } from './pose-scheduler.mjs';
import {
  agentApiPathFile, hookStatePath, isConversationId, pendingApprovalsPath,
  readActiveConversation, readHookSessions, readJson, readPendingApprovals
} from './runtime-paths.mjs';
import { resolveAgyExecutable } from '../sidecars/gemini_chan/quota-client.mjs';

const execFileAsync = promisify(execFile);
const transcriptTailBytes = 32 * 1024;
const recentBrainWindowMs = 24 * 60 * 60_000;

function isAbsolutePath(value) {
  return typeof value === 'string' && isAbsolute(value) &&
    (process.platform !== 'win32' || parse(value).root.length > 1);
}

function stripPromptTags(value) {
  if (typeof value !== 'string') return '';
  let cleaned = value
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, ' ');
  const userRequestMatch = cleaned.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (userRequestMatch) cleaned = userRequestMatch[1];
  return cleaned.replace(/<\/?(?:USER_REQUEST|ADDITIONAL_METADATA|SYSTEM_MESSAGE)>/gi, ' ');
}

function compactSnippet(value, maxLength = 180) {
  if (typeof value !== 'string') return null;
  const normalized = stripPromptTags(value).replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  return normalized.length > maxLength ? normalized.slice(0, maxLength - 1) + '…' : normalized;
}

function directoryExists(path) {
  if (!isAbsolutePath(path)) return false;
  try { return statSync(path).isDirectory(); } catch { return false; }
}

function executableExists(path, platform = process.platform) {
  if (!isAbsolutePath(path)) return false;
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveAgentApiExecutable({
  env = process.env,
  recordedPath,
  pathFile = agentApiPathFile,
  platform = process.platform
} = {}) {
  const candidates = [];
  const stored = recordedPath ?? (() => {
    try { return statSync(pathFile).isFile() ? undefined : null; } catch { return null; }
  })();
  if (typeof recordedPath === 'string' && recordedPath.trim()) candidates.push(recordedPath.trim());
  else if (stored === undefined) {
    try {
      const fd = openSync(pathFile, 'r');
      try {
        const buf = Buffer.alloc(1024);
        const bytes = readSync(fd, buf, 0, buf.length, 0);
        const line = buf.toString('utf8', 0, bytes).trim();
        if (line) candidates.push(line);
      } finally { closeSync(fd); }
    } catch {}
  }

  const windows = platform === 'win32';
  const name = windows ? 'agentapi.exe' : 'agentapi';
  const pathEnv = env.PATH ?? (windows ? env.Path : undefined) ?? '';
  for (const dir of pathEnv.split(windows ? ';' : ':')) {
    const clean = dir.trim().replace(/^"+|"+$/g, '');
    if (isAbsolutePath(clean)) candidates.push(join(clean, name));
  }

  for (const candidate of new Set(candidates)) {
    if (executableExists(candidate, platform)) return candidate;
  }
}

function extractStepText(step) {
  if (!step || typeof step !== 'object') return null;
  for (const key of ['content', 'text', 'message', 'userMessage', 'response', 'summary']) {
    if (typeof step[key] === 'string' && step[key].trim()) return step[key];
  }
  if (Array.isArray(step.parts)) {
    const joined = step.parts.map(part => part?.text).filter(Boolean).join(' ');
    if (joined.trim()) return joined;
  }
  return null;
}

function extractToolCallSummary(step) {
  if (!Array.isArray(step?.tool_calls) || !step.tool_calls.length) return null;
  const last = step.tool_calls.at(-1);
  const name = typeof last?.name === 'string'
    ? last.name.replace(/^(?:client:|mcp:[^:]+:|default_api:|cortex_step_type_)+/, '') : '';
  const args = last?.args && typeof last.args === 'object' ? last.args : {};
  const detail = args.toolSummary ?? args.CommandLine ?? args.command ?? args.Path ?? args.path;
  if (typeof detail === 'string' && detail.trim()) {
    return compactSnippet(name ? `${name}: ${detail}` : detail, 140);
  }
  return compactSnippet(name, 80);
}

export function readTranscriptPreview(transcriptPath, cache = new Map()) {
  if (!isAbsolutePath(transcriptPath)) return null;
  let info;
  try { info = statSync(transcriptPath); } catch { return null; }
  if (!info.isFile() || info.size <= 0) return null;

  const key = `${info.mtimeMs}:${info.size}`;
  const cached = cache.get(transcriptPath);
  if (cached?.key === key) return cached.value;

  let text = '';
  try {
    const start = Math.max(0, info.size - transcriptTailBytes);
    const length = info.size - start;
    const buffer = Buffer.alloc(length);
    const fd = openSync(transcriptPath, 'r');
    try {
      const bytesRead = readSync(fd, buffer, 0, length, start);
      text = buffer.toString('utf8', 0, bytesRead);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }

  const lines = text.split('\n');
  if (info.size > transcriptTailBytes) lines.shift();
  let lastUser = null;
  let lastAssistant = null;
  let lastToolSummary = null;
  let updatedAt = Math.round(info.mtimeMs);
  for (const line of lines) {
    if (!line.trim()) continue;
    let step;
    try { step = JSON.parse(line); } catch { continue; }
    const type = String(step?.type || step?.role || '').toUpperCase();
    const ts = Date.parse(step?.created_at || step?.timestamp || '');
    if (Number.isFinite(ts)) updatedAt = Math.max(updatedAt, ts);
    if (type === 'SYSTEM_MESSAGE' || type === 'GENERIC') continue;
    const content = compactSnippet(extractStepText(step), 180);
    if (/USER/.test(type)) {
      if (content) lastUser = content;
    } else if (/ASSISTANT|PLANNER|MODEL|RESPONSE/.test(type)) {
      if (content) lastAssistant = content;
      const toolHint = extractToolCallSummary(step);
      if (toolHint) lastToolSummary = toolHint;
    }
  }

  const value = { lastUser, lastAssistant, lastToolSummary, updatedAt };
  cache.set(transcriptPath, { key, value });
  return value;
}

export async function fetchLsConversations({
  env = process.env,
  fetchImpl = globalThis.fetch,
  timeoutMs = 1500
} = {}) {
  const address = env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const token = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (!address || !token || typeof fetchImpl !== 'function') return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = /^https?:\/\//i.test(address)
      ? `${address.replace(/\/$/, '')}/product.v1.ConversationService/ListConversations`
      : `http://${address}/product.v1.ConversationService/ListConversations`;
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': token
      },
      body: JSON.stringify({ pageSize: 20, includeArchived: false }),
      signal: controller.signal
    });
    if (!response.ok) return [];
    const payload = await response.json();
    return Array.isArray(payload?.conversations) ? payload.conversations : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function scanRecentBrainTranscripts(appDataDirs, now) {
  const results = [];
  for (const dir of appDataDirs ?? []) {
    const brainDir = join(dir, 'brain');
    let entries;
    try { entries = readdirSync(brainDir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || !isConversationId(entry.name)) continue;
      const transcriptPath = join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
      let info;
      try { info = statSync(transcriptPath); } catch { continue; }
      if (!info.isFile() || now - info.mtimeMs > recentBrainWindowMs) continue;
      results.push({ conversationId: entry.name, transcriptPath, updatedAt: Math.round(info.mtimeMs) });
    }
  }
  return results.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 12);
}

const statusOrder = { waiting_approval: 0, running: 1, error: 2, idle: 3 };

export async function listLiveConversations({
  now = Date.now(),
  hookFile = hookStatePath,
  activeFile,
  pendingFile = pendingApprovalsPath,
  appDataDirs = findAppDataDirs(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  transcriptCache = new Map()
} = {}) {
  const foregroundId = readActiveConversation(activeFile, undefined, now);
  const hookSessions = readHookSessions(hookFile, now);
  const pendingApprovals = readPendingApprovals(pendingFile, now);
  const lsConversations = await fetchLsConversations({ env, fetchImpl });

  const byId = new Map();
  const ensure = id => {
    const key = id || '__anonymous__';
    let item = byId.get(key);
    if (!item) {
      item = {
        id: id || null,
        title: null,
        workspace: null,
        cwd: null,
        modelName: null,
        status: 'idle',
        phase: 'idle',
        tool: null,
        toolSummary: null,
        lastPrompt: null,
        lastAssistant: null,
        transcriptPath: null,
        updatedAt: 0,
        isForeground: Boolean(id && foregroundId === id),
        pendingApproval: null
      };
      byId.set(key, item);
    }
    return item;
  };

  for (const conv of lsConversations) {
    if (!isConversationId(conv?.id)) continue;
    const item = ensure(conv.id);
    const title = compactSnippet(conv.annotations?.title || conv.state?.summary, 90);
    if (title) item.title = title;
    const runState = String(conv.state?.runState || '');
    if (runState === 'RUN_STATE_RUNNING') {
      item.status = 'running';
      item.phase = 'thinking';
    }
    const ts = Date.parse(conv.state?.updateTime || conv.metadata?.createTime || '');
    if (Number.isFinite(ts)) item.updatedAt = Math.max(item.updatedAt, ts);
  }

  for (const session of hookSessions) {
    const id = isConversationId(session.conversationId) ? session.conversationId : null;
    const item = ensure(id);
    if (session.workspace) item.workspace = session.workspace;
    if (session.cwd) item.cwd = session.cwd;
    if (session.modelName) item.modelName = session.modelName;
    if (session.lastPrompt) item.lastPrompt = session.lastPrompt;
    if (session.transcriptPath) item.transcriptPath = session.transcriptPath;
    if (session.tool) item.tool = session.tool;
    if (session.toolSummary) item.toolSummary = session.toolSummary;
    if (Number.isFinite(session.updatedAt)) item.updatedAt = Math.max(item.updatedAt, session.updatedAt);

    const work = leasedWork(session, now);
    if (session.waitingApproval?.expiresAt > now) {
      item.status = 'waiting_approval';
      item.phase = work || session.state || 'wrench';
    } else if (work) {
      item.status = 'running';
      item.phase = work;
    } else if (session.errorUntil > now) {
      item.status = 'error';
      item.phase = 'error';
    } else if (item.status !== 'running') {
      item.status = 'idle';
      item.phase = session.state || 'idle';
    }
  }

  for (const approval of pendingApprovals) {
    const id = isConversationId(approval.conversationId) ? approval.conversationId : null;
    const item = ensure(id);
    item.status = 'waiting_approval';
    item.pendingApproval = approval;
    item.tool = approval.tool || item.tool;
    item.toolSummary = approval.summary || item.toolSummary;
    if (approval.workspace && !item.workspace) item.workspace = approval.workspace;
    if (approval.cwd && !item.cwd) item.cwd = approval.cwd;
    item.updatedAt = Math.max(item.updatedAt, approval.createdAt || now);
  }

  for (const local of scanRecentBrainTranscripts(appDataDirs, now)) {
    const item = ensure(local.conversationId);
    if (!item.transcriptPath) item.transcriptPath = local.transcriptPath;
    item.updatedAt = Math.max(item.updatedAt, local.updatedAt);
  }

  const conversations = [...byId.values()].map(item => {
    const preview = item.transcriptPath ? readTranscriptPreview(item.transcriptPath, transcriptCache) : null;
    const lastPrompt = item.lastPrompt || preview?.lastUser || null;
    const lastAssistant = preview?.lastAssistant || null;
    const toolSummary = item.toolSummary || preview?.lastToolSummary || null;
    const updatedAt = Math.max(item.updatedAt, preview?.updatedAt || 0);
    const title = item.title || lastPrompt || item.workspace || (item.id ? item.id.slice(0, 8) : 'Current session');
    return {
      ...item,
      title,
      toolSummary,
      lastPrompt,
      lastAssistant,
      updatedAt
    };
  }).sort((a, b) => {
    const statusDiff = (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9);
    if (statusDiff !== 0) return statusDiff;
    if (a.isForeground !== b.isForeground) return Number(b.isForeground) - Number(a.isForeground);
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  }).slice(0, 15);

  const runningCount = conversations.filter(item => item.status === 'running').length;
  const waitingCount = pendingApprovals.length;
  return { conversations, pendingApprovals, runningCount, waitingCount };
}

function spawnDetached(command, args, cwd, spawnFn = spawn) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawnFn(command, args, {
      cwd: directoryExists(cwd) ? cwd : homedir(),
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    let settled = false;
    child.once('error', error => {
      if (settled) return;
      settled = true;
      rejectPromise(error);
    });
    child.unref();
    setImmediate(() => {
      if (settled) return;
      settled = true;
      resolvePromise(true);
    });
  });
}

export async function sendQuickReply({
  conversationId,
  prompt,
  cwd,
  env = process.env,
  runFile = execFileAsync,
  spawnFn = spawn,
  platform = process.platform,
  recordedAgentApiPath,
  agentApiFile = agentApiPathFile,
  agyExecutable
} = {}) {
  const cleanPrompt = typeof prompt === 'string' ? prompt.trim() : '';
  if (!isConversationId(conversationId)) return { ok: false, error: 'Invalid conversation ID.' };
  if (!cleanPrompt) return { ok: false, error: 'Prompt cannot be empty.' };

  const agentApi = resolveAgentApiExecutable({ env, recordedPath: recordedAgentApiPath, pathFile: agentApiFile, platform });
  if (agentApi) {
    try {
      await runFile(agentApi, ['send-message', conversationId, cleanPrompt], {
        env, timeout: 10_000, maxBuffer: 64 * 1024, windowsHide: true
      });
      return { ok: true, method: 'agentapi', conversationId };
    } catch {
      // Fall through to agy CLI when agentapi is outside host runtime.
    }
  }

  const agy = agyExecutable ?? resolveAgyExecutable({ env, platform });
  if (!isAbsolutePath(agy)) {
    return { ok: false, error: 'Neither agentapi nor agy CLI was found.' };
  }
  try {
    await spawnDetached(agy, ['--conversation', conversationId, '-p', cleanPrompt], cwd, spawnFn);
    return { ok: true, method: 'agy', conversationId };
  } catch (error) {
    return { ok: false, error: error?.message || 'Could not launch agy CLI.' };
  }
}

export async function startQuickChat({
  prompt,
  cwd,
  projectId,
  env = process.env,
  fetchImpl = globalThis.fetch,
  runFile = execFileAsync,
  spawnFn = spawn,
  platform = process.platform,
  recordedAgentApiPath,
  agentApiFile = agentApiPathFile,
  agyExecutable
} = {}) {
  const cleanPrompt = typeof prompt === 'string' ? prompt.trim() : '';
  if (!cleanPrompt) return { ok: false, error: 'Prompt cannot be empty.' };

  const address = env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const token = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (address && token && typeof fetchImpl === 'function') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const url = /^https?:\/\//i.test(address)
        ? `${address.replace(/\/$/, '')}/product.v1.ConversationService/CreateConversation`
        : `http://${address}/product.v1.ConversationService/CreateConversation`;
      const body = {
        prompt: [{ text: cleanPrompt }],
        ...(typeof projectId === 'string' && projectId.trim() ? { projectId: projectId.trim() } : {})
      };
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': token
        },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      if (response.ok) {
        const result = await response.json().catch(() => ({}));
        return { ok: true, method: 'conversation-service', conversationId: result?.conversation?.id };
      }
    } catch {
      // Fall through to agentapi / agy CLI.
    } finally {
      clearTimeout(timer);
    }
  }

  const agentApi = resolveAgentApiExecutable({ env, recordedPath: recordedAgentApiPath, pathFile: agentApiFile, platform });
  if (agentApi) {
    try {
      await runFile(agentApi, ['new-conversation', cleanPrompt], {
        env, timeout: 10_000, maxBuffer: 64 * 1024, windowsHide: true
      });
      return { ok: true, method: 'agentapi' };
    } catch {
      // agentapi new-conversation may require a sidecar projectId; fall back to agy CLI.
    }
  }

  const agy = agyExecutable ?? resolveAgyExecutable({ env, platform });
  if (!isAbsolutePath(agy)) {
    return { ok: false, error: 'Neither ConversationService, agentapi, nor agy CLI is available.' };
  }
  try {
    await spawnDetached(agy, ['-p', cleanPrompt], cwd, spawnFn);
    return { ok: true, method: 'agy' };
  } catch (error) {
    return { ok: false, error: error?.message || 'Could not launch agy CLI.' };
  }
}
