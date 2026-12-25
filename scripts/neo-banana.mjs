import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { findAppDataDirs, findHostAppDataDir, parseSteps } from './context-engine.mjs';
import { mergeSteps, transcriptFiles } from './transcripts.mjs';

const FIVE_HOURS_MS = 5 * 3_600_000;
const DEFAULT_LOOKBACK_MS = 6 * 3_600_000;
const DEFAULT_BUSY_TTL_MS = 15 * 60_000;
const DEFAULT_ERROR_TTL_MS = 10 * 60_000;
const DEFAULT_SCAN_THROTTLE_MS = 15_000;
const FILE_CACHE_LIMIT = 64;

const IMAGE_QUOTA_429_RE =
  /image generation quota exceeded[\s\S]*?(?:ResourceExhausted,\s*HTTP\s*429|RESOURCE_EXHAUSTED\s*\(code\s*429\))(?:[\s\S]*?reset(?:s)?\s+(?:after|in)\s+((?:\d+h)?(?:\d+m)?(?:\d+(?:\.\d+)?s)?))?/i;

const BASELINE_QUOTA_429_RE =
  /^(?:\s*The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[^\n]*\s*)?(?:<SYSTEM_MESSAGE>\s*)?\[Message\]\s+timestamp=([0-9T:+\-.Z]+)\s+sender=system\b[^\n]*\bcontent=The subagent [^\n]*\(image-generator\)[^\n]*encountered an error[^\n]*RESOURCE_EXHAUSTED\s*\(code\s*429\):(?:[^\n]*Resets?\s+in\s+((?:\d+h)?(?:\d+m)?(?:\d+(?:\.\d+)?s)?))?/i;

const SERVER_BUSY_503_RE =
  /image failed to generate:[\s\S]*?(?:Unavailable,\s*HTTP\s*503|UNAVAILABLE\s*\(code\s*503\))/i;
const SERVER_BUSY_MODEL_RE = /No capacity available for model\s+([\w.-]+)/i;

const SERVER_ERROR_5XX_RE =
  /image failed to generate:[\s\S]*?(?:HTTP\s*(500|504)|code\s*(500|504)|\b(INTERNAL|DEADLINE_EXCEEDED)\b)/i;

const IMAGE_BLOCK_RE =
  /\b(IMAGE_SAFETY|IMAGE_PROHIBITED_CONTENT|IMAGE_RECITATION|IMAGE_OTHER|NO_IMAGE)\b/i;

const IMAGE_STEP_ERROR_PREFIX_RE =
  /^(?:Created At:[^\n]*\r?\n)?(?:Completed At:[^\n]*\r?\n)?(?:Encountered error in (?:step|tool) execution:\s*)?image (?:generation quota exceeded|failed to generate)/i;
const SHELL_OUTPUT_PREFIX_RE =
  /^(?:Created At:[^\n]*\r?\n)?(?:Completed At:[^\n]*\r?\n)?Command exited with code\b/i;
const STEP_ERROR_MARKER_RE = /Encountered error in step execution:|image failed to generate:|image generation quota exceeded/i;
const IMAGE_CONTEXT_RE = /image failed to generate:|generate_image/i;
const HEADER_COMPLETED_AT_RE = /^(?:Created At:\s*[0-9T:+\-.Z]+\r?\n)?Completed At:\s*([0-9T:+\-.Z]+)/i;
const HEADER_CREATED_AT_RE = /^Created At:\s*([0-9T:+\-.Z]+)/i;

const isValidId = id => typeof id === 'string' && id.length > 0 && id.length <= 128 && !/[^\w-]/.test(id);
const fp = file => file ? `${file.info.mtimeMs}:${file.info.size}` : '';

function safeReaddir(targetPath) {
  try {
    return readdirSync(targetPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function parseDurationMs(text) {
  if (!text) return null;
  const trimmed = String(text).trim();
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/i.exec(trimmed);
  if (!match || (!match[1] && !match[2] && !match[3])) return null;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2] ?? 0);
  const seconds = Number(match[3] ?? 0);
  const total = Math.round((hours * 3600 + minutes * 60 + seconds) * 1000);
  return Number.isFinite(total) && total > 0 ? total : null;
}

function stepText(step) {
  const parts = [];
  if (typeof step.content === 'string' && step.content) parts.push(step.content);
  if (typeof step.error === 'string' && step.error) parts.push(step.error);
  if (typeof step.message === 'string' && step.message) parts.push(step.message);
  return parts.join('\n');
}

function parseStepTimestamp(step, text, fallbackMs) {
  const type = typeof step.type === 'string' ? step.type.toUpperCase() : '';
  const isToolResult = type === 'GENERIC' || /^TOOL_(?:RESULT|OUTPUT|RESPONSE)$/.test(type) || type === 'FUNCTION_RESPONSE';
  const completed = HEADER_COMPLETED_AT_RE.exec(text)?.[1];
  if (isToolResult && completed) {
    const ms = Date.parse(completed);
    if (Number.isFinite(ms)) return ms;
  }
  if (typeof step.created_at === 'string') {
    const ms = Date.parse(step.created_at);
    if (Number.isFinite(ms)) return ms;
  }
  if (completed) {
    const ms = Date.parse(completed);
    if (Number.isFinite(ms)) return ms;
  }
  const created = HEADER_CREATED_AT_RE.exec(text)?.[1];
  if (created) {
    const ms = Date.parse(created);
    if (Number.isFinite(ms)) return ms;
  }
  return fallbackMs;
}

function isErrorStep(step) {
  const status = typeof step.status === 'string' ? step.status.toUpperCase() : '';
  if (status === 'ERROR') return true;
  if (typeof step.error === 'string' && step.error.trim().length > 0) return true;
  return false;
}

function isSystemMessage(step) {
  const source = typeof step.source === 'string' ? step.source.toUpperCase() : '';
  const type = typeof step.type === 'string' ? step.type.toUpperCase() : '';
  return source === 'SYSTEM' || type === 'SYSTEM_MESSAGE';
}

function classifyBaselineError(text, at) {
  const baseMatch = BASELINE_QUOTA_429_RE.exec(text);
  if (!baseMatch) return null;
  const msgAt = Date.parse(baseMatch[1]);
  const eventAt = Number.isFinite(msgAt) ? msgAt : at;
  const durMs = baseMatch[2] ? parseDurationMs(baseMatch[2]) : null;
  return {
    kind: 'quota_reached',
    at: eventAt,
    quotaScope: 'baseline',
    httpStatus: 429,
    errorCode: 'RESOURCE_EXHAUSTED',
    ...(durMs !== null ? { resetAt: new Date(eventAt + durMs).toISOString() } : {}),
    detail: 'Baseline quota reached (HTTP 429 RESOURCE_EXHAUSTED)'
  };
}

function classifyToolError(step, text, at, pendingTool) {
  if (!isErrorStep(step)) return null;
  if (typeof step.exit_code === 'number' || SHELL_OUTPUT_PREFIX_RE.test(text)) return null;

  const errorText = typeof step.error === 'string' && step.error.trim().length > 0
    ? step.error
    : text;

  if (pendingTool !== 'generate_image' && !IMAGE_STEP_ERROR_PREFIX_RE.test(errorText)) {
    return null;
  }

  const imgQuotaMatch = IMAGE_QUOTA_429_RE.exec(errorText);
  if (imgQuotaMatch) {
    const durMs = imgQuotaMatch[1] ? parseDurationMs(imgQuotaMatch[1]) : null;
    return {
      kind: 'quota_reached',
      at,
      quotaScope: 'image_bucket',
      httpStatus: 429,
      errorCode: 'RESOURCE_EXHAUSTED',
      ...(durMs !== null ? { resetAt: new Date(at + durMs).toISOString() } : {}),
      detail: 'Image quota exhausted (HTTP 429 RESOURCE_EXHAUSTED)'
    };
  }

  const busyMatch = SERVER_BUSY_503_RE.exec(errorText);
  if (busyMatch) {
    const model = SERVER_BUSY_MODEL_RE.exec(errorText)?.[1] || 'gemini-nano-banana-3';
    return {
      kind: 'server_busy',
      at,
      model,
      httpStatus: 503,
      errorCode: 'UNAVAILABLE',
      detail: `Google server out of capacity for ${model} (not your quota)`
    };
  }

  const serverErrMatch = SERVER_ERROR_5XX_RE.exec(errorText);
  if (serverErrMatch) {
    const codeStr = serverErrMatch[1] || serverErrMatch[2];
    const errToken = (serverErrMatch[3] || '').toUpperCase();
    const httpStatus = codeStr ? Number(codeStr) : errToken === 'DEADLINE_EXCEEDED' ? 504 : 500;
    const errorCode = errToken || (httpStatus === 504 ? 'DEADLINE_EXCEEDED' : 'INTERNAL');
    return {
      kind: 'error',
      at,
      httpStatus,
      errorCode,
      detail: `Transient image generation error (HTTP ${httpStatus} ${errorCode})`
    };
  }

  if (pendingTool === 'generate_image' || IMAGE_CONTEXT_RE.test(errorText)) {
    const blockMatch = IMAGE_BLOCK_RE.exec(errorText);
    if (blockMatch) {
      const errorCode = blockMatch[1].toUpperCase();
      return {
        kind: 'blocked',
        at,
        errorCode,
        detail: `Last image blocked (${errorCode})`
      };
    }
  }

  return null;
}

function extractFileEvents(steps, fallbackMs) {
  const events = [];
  const callTimestamps = [];
  let calls = [];

  for (const step of steps) {
    const type = typeof step.type === 'string' ? step.type.toUpperCase() : '';
    const text = stepText(step);
    const at = parseStepTimestamp(step, text, fallbackMs);

    if (type === 'PLANNER_RESPONSE') {
      const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      if (toolCalls.length) {
        for (const tc of toolCalls) {
          if (tc?.name === 'generate_image') callTimestamps.push(at);
        }
        calls = toolCalls.map(tc => tc?.name);
      }
      continue;
    }

    if (isSystemMessage(step)) {
      const baseEvent = classifyBaselineError(text, at);
      if (baseEvent) events.push(baseEvent);
      continue;
    }

    const explicitTool = typeof step.tool_name === 'string' && step.tool_name ? step.tool_name : undefined;
    const isToolResultStep =
      type === 'GENERIC' ||
      /^TOOL_(?:RESULT|OUTPUT|RESPONSE)$/.test(type) ||
      type === 'FUNCTION_RESPONSE' ||
      Boolean(explicitTool);
    const errorStep = isErrorStep(step);

    if (!isToolResultStep && !errorStep) continue;

    let pendingTool = explicitTool;
    let alreadyCounted = false;
    if (explicitTool) {
      const idx = calls.indexOf(explicitTool);
      if (idx !== -1) {
        calls.splice(idx, 1);
        alreadyCounted = explicitTool === 'generate_image';
      }
    } else if (isToolResultStep) {
      const queuedTool = calls.shift();
      pendingTool = queuedTool;
      alreadyCounted = queuedTool === 'generate_image';
    }

    if (errorStep) {
      if (pendingTool !== undefined && pendingTool !== 'generate_image') continue;
      if (pendingTool === undefined && !IMAGE_CONTEXT_RE.test(text) && !IMAGE_QUOTA_429_RE.test(text)) continue;
      const errEvent = classifyToolError(step, text, at, pendingTool);
      if (errEvent) {
        events.push(errEvent);
        if (!alreadyCounted) callTimestamps.push(at);
      }
      continue;
    }

    if (pendingTool === 'generate_image' && !STEP_ERROR_MARKER_RE.test(text)) {
      if (!alreadyCounted) callTimestamps.push(at);
      events.push({ kind: 'success', at, detail: 'Image generated successfully' });
    }
  }

  return { events, callTimestamps };
}

function buildStatus(events, callTimestamps, now, busyTtlMs, errorTtlMs) {
  const cutoff5h = now - FIVE_HOURS_MS;
  const recentCalls5h = callTimestamps.filter(ts => ts >= cutoff5h && ts <= now + 60_000).length;

  let latest;
  for (const ev of events) {
    if (!latest || ev.at >= latest.at) latest = ev;
  }

  let state = 'ready';
  let model;
  let resetAt;
  let lastEventAt;
  let quotaScope;
  let httpStatus;
  let errorCode;
  let detail;

  if (latest) {
    lastEventAt = new Date(latest.at).toISOString();
    const ageMs = Math.max(0, now - latest.at);
    if (latest.kind === 'quota_reached') {
      const resetMs = latest.resetAt ? Date.parse(latest.resetAt) : NaN;
      const active = Number.isFinite(resetMs) ? resetMs > now : ageMs < errorTtlMs;
      if (active) {
        state = 'quota_reached';
        if (Number.isFinite(resetMs)) resetAt = latest.resetAt;
        quotaScope = latest.quotaScope;
        httpStatus = latest.httpStatus;
        errorCode = latest.errorCode;
        detail = latest.detail;
      }
    } else if (latest.kind === 'server_busy') {
      if (ageMs < busyTtlMs) {
        state = 'server_busy';
        model = latest.model;
        httpStatus = latest.httpStatus;
        errorCode = latest.errorCode;
        detail = latest.detail;
      }
    } else if (latest.kind === 'error') {
      if (ageMs < errorTtlMs) {
        state = 'error';
        httpStatus = latest.httpStatus;
        errorCode = latest.errorCode;
        detail = latest.detail;
      }
    } else if (latest.kind === 'blocked') {
      if (ageMs < errorTtlMs) {
        state = 'blocked';
        errorCode = latest.errorCode;
        detail = latest.detail;
      }
    }
  }

  if (state === 'ready') {
    detail = recentCalls5h > 0
      ? `Neon Banana ready · ${recentCalls5h} in 5h`
      : 'Neon Banana ready';
  }

  const etag = createHash('sha256')
    .update(JSON.stringify([state, model ?? '', quotaScope ?? '', resetAt ?? '', lastEventAt ?? '', recentCalls5h, httpStatus ?? '', errorCode ?? '']))
    .digest('hex')
    .slice(0, 16);

  return {
    state,
    ...(model ? { model } : {}),
    ...(resetAt ? { resetAt } : {}),
    ...(lastEventAt ? { lastEventAt } : {}),
    ...(quotaScope ? { quotaScope } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(detail ? { detail } : {}),
    recentCalls5h,
    etag
  };
}

export function createNeoBananaTracker(options = {}) {
  const hasCustomHome = options.home !== undefined;
  const {
    directory,
    home = homedir(),
    clock = Date.now,
    lookbackMs = DEFAULT_LOOKBACK_MS,
    busyTtlMs = DEFAULT_BUSY_TTL_MS,
    errorTtlMs = DEFAULT_ERROR_TTL_MS,
    scanThrottleMs = DEFAULT_SCAN_THROTTLE_MS
  } = options;

  const fileCache = new Map();
  let activeEntries = new Map();
  let lastScanAt = -Infinity;
  let lastActiveKey = '';

  function rememberFile(cacheKey, summary) {
    fileCache.delete(cacheKey);
    fileCache.set(cacheKey, summary);
    if (fileCache.size > FILE_CACHE_LIMIT) {
      const oldest = fileCache.keys().next().value;
      if (oldest !== undefined) fileCache.delete(oldest);
    }
    return summary;
  }

  function resolveBrains() {
    if (directory) return [directory];
    if (!hasCustomHome) {
      const hostDir = findHostAppDataDir();
      if (hostDir) return [join(hostDir, 'brain')];
    }
    return findAppDataDirs({ home }).map(appDataDir => join(appDataDir, 'brain'));
  }

function mergeTranscriptSteps(fullSteps, compactSteps, compactIsOlder) {
  const merged = mergeSteps(fullSteps, compactSteps, compactIsOlder);
  if (compactIsOlder || !fullSteps.length || !compactSteps.length) return merged;
  const lastFull = fullSteps.at(-1);
  if (Number.isSafeInteger(lastFull.step_index) || !lastFull.created_at) return merged;

  const keyOf = step => Number.isSafeInteger(step.step_index)
    ? `index:${step.step_index}`
    : `row:${step.type}:${step.created_at ?? ''}:${JSON.stringify(step)}`;
  const fullPositions = new Set(fullSteps.map(keyOf));
  let anchor = compactSteps.length - 1;
  while (anchor >= 0 && !fullPositions.has(keyOf(compactSteps[anchor]))) anchor -= 1;

  const seen = new Set(merged.map(keyOf));
  const extra = [];
  for (const step of compactSteps.slice(anchor + 1)) {
    if (Number.isSafeInteger(step.step_index) || step.created_at !== lastFull.created_at) continue;
    const key = keyOf(step);
    if (seen.has(key)) continue;
    seen.add(key);
    extra.push(step);
  }
  return extra.length ? [...merged, ...extra] : merged;
}

  function loadConversation(brainDir, convId, cutoff) {
    const [full, compact] = transcriptFiles(brainDir, convId);
    const latestMtime = Math.max(full?.info.mtimeMs ?? -Infinity, compact?.info.mtimeMs ?? -Infinity);
    if (latestMtime < cutoff) return null;

    const cacheKey = `${brainDir}/${convId}`;
    const key = `${fp(full)}|${fp(compact)}`;
    let cached = fileCache.get(cacheKey);
    if (cached?.key !== key) {
      try {
        const fullSteps = full ? parseSteps(readFileSync(full.path, 'utf8')) : [];
        const compactSteps = compact ? parseSteps(readFileSync(compact.path, 'utf8')) : [];
        const steps = mergeTranscriptSteps(fullSteps, compactSteps, (compact?.info.mtimeMs ?? 0) < (full?.info.mtimeMs ?? 0));
        const extracted = extractFileEvents(steps, latestMtime);
        cached = rememberFile(cacheKey, { key, ...extracted });
      } catch {
        return null;
      }
    }
    return { cacheKey, cached };
  }

  function scan(now) {
    const cutoff = now - lookbackMs;
    const nextActive = new Map();

    for (const brainDir of resolveBrains()) {
      for (const entry of safeReaddir(brainDir)) {
        if (!entry.isDirectory() || !isValidId(entry.name)) continue;
        const loaded = loadConversation(brainDir, entry.name, cutoff);
        if (loaded) nextActive.set(loaded.cacheKey, loaded.cached);
      }
    }

    activeEntries = nextActive;
    lastScanAt = now;
  }

  function refreshActive(convId, now) {
    const cutoff = now - lookbackMs;
    for (const brainDir of resolveBrains()) {
      const [full, compact] = transcriptFiles(brainDir, convId);
      if (!full && !compact) continue;
      const loaded = loadConversation(brainDir, convId, cutoff);
      const cacheKey = `${brainDir}/${convId}`;
      if (loaded) activeEntries.set(cacheKey, loaded.cached);
      else activeEntries.delete(cacheKey);
      return;
    }
  }

  function readCurrent(nowArg, activeConversationId, activeContextEtag) {
    const now = nowArg instanceof Date ? nowArg.getTime() : typeof nowArg === 'number' ? nowArg : clock();
    try {
      const activeKey = activeConversationId && isValidId(activeConversationId) && activeContextEtag
        ? `${activeConversationId}:${activeContextEtag}`
        : '';
      if (lastScanAt === -Infinity || now < lastScanAt || now - lastScanAt >= scanThrottleMs) {
        scan(now);
        lastActiveKey = activeKey;
      } else if (activeKey && activeKey !== lastActiveKey) {
        lastActiveKey = activeKey;
        refreshActive(activeConversationId, now);
      }

      const events = [];
      const callTimestamps = [];
      for (const entry of activeEntries.values()) {
        events.push(...entry.events);
        callTimestamps.push(...entry.callTimestamps);
      }
      return buildStatus(events, callTimestamps, now, busyTtlMs, errorTtlMs);
    } catch {
      return buildStatus([], [], now, busyTtlMs, errorTtlMs);
    }
  }

  return { readCurrent };
}
