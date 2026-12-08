import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, watchFile, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDesktopController } from '../../scripts/desktop-pet.mjs';
import { listLiveConversations, resolveAgentApiExecutable, sendQuickReply, startQuickChat } from '../../scripts/conversation-bridge.mjs';
import { createPoseScheduler, isWorkRecovering, leasedWork } from '../../scripts/pose-scheduler.mjs';
import { bubbleDurationMs, minDisplayMs } from '../../desktop/quote-throttle.mjs';
import { SidecarApp, Response } from 'sidecar_sdk';
import { findHostAppDataDir } from '../../scripts/context-engine.mjs';
import {
  agentApiPathFile, countRunningHookSessions, customQuotesPath, hookStatePath, quotaRefreshPath, quotaSnapshotPath, isConversationId,
  desktopMask, desktopRuntimeDir, desktopToyPath, displayKeys, readActiveConversation, readContextSnapshot, readHookState, readUnifiedConfig, reportVisibleConversation,
  readJson, setUnifiedConfig, settingsPath, toggleDesktopMask, writeApprovalDecision, writeContextSnapshot, writeJson
} from '../../scripts/runtime-paths.mjs';
import { createContextSource } from './context.mjs';
import { createConversationBubbles, createPetPokes, createSleepTaps, isWorking } from './interactions.mjs';
import { createClipPlayback, createHookOneShots, createIdleCycle, oneShotMs } from './idle.mjs';
import { resolveVideo, withVideo } from './video-assets.mjs';
import { mergeLocalizedQuotes } from './quotes.mjs';
import { completionCue, soundForAction } from './sfx.mjs';
import { formatCountdown, formatPercent } from './quota-format.mjs';
import { emptyQuota, freshQuota, quotaGroups, quotaPool, quotaRefreshIntervalMs, quotaSignals } from './quota.mjs';
import { fetchAgyQuota } from './quota-client.mjs';
import { createUpdateChecker } from './update-checker.mjs';

try {
  const runtimeDir = dirname(desktopRuntimeDir);
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(runtimeDir, 'node-path'), process.execPath + '\n', { mode: 0o600 });
  const agentApi = resolveAgentApiExecutable();
  if (agentApi) writeFileSync(agentApiPathFile, agentApi + '\n', { mode: 0o600 });
} catch {}

if (process.platform === 'win32') {
  try {
    const path = new URL('../../hooks.json', import.meta.url);
    const hooks = readFileSync(path, 'utf8');
    const updated = hooks.replaceAll('./scripts/run-hook.sh', 'node ./scripts/hook-bridge.mjs');
    if (updated !== hooks) writeFileSync(path, updated);
  } catch {}
}

const app = new SidecarApp();
const updates = createUpdateChecker();
const readConfig = file => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
const actions = readConfig('./actions.json');
const builtInQuotes = readConfig('./quotes.json');
const localizedQuotes = { zh: readConfig('./quotes-zh.json'), ja: readConfig('./quotes-ja.json') };
const actionIds = actions.map(action => action.id);
const videoDirectory = fileURLToPath(new URL('../../assets/videos/', import.meta.url));
const idleState = createIdleCycle(actions.map(action => withVideo(videoDirectory, action)));
let schedulePose = createPoseScheduler();
const hookOneShots = createHookOneShots();
const oneShotIds = new Set(actions.filter(action => action.oneShot).map(action => action.id));
const desktopPet = createDesktopController(fileURLToPath(new URL('../../desktop/', import.meta.url)), { hostPid: process.ppid });
let desktopTransition = 0;
let desktopHint = '';
let desktopTarget;

function desktopStatus() {
  const status = desktopPet.status();
  return { ...status, active: desktopTarget ?? status.running, hint: desktopHint };
}

function reconcileDesktop(config) {
  const transition = ++desktopTransition;
  desktopHint = '';
  desktopTarget = desktopMask(config) !== 0;
  const operation = desktopTarget ? desktopPet.ensureRunning() : desktopPet.ensureStopped();
  void operation.then(result => {
    if (transition === desktopTransition) desktopHint = result.hint || '';
  }).catch(() => {
    if (transition === desktopTransition) desktopHint = 'Could not reach the desktop pet controls. Try again.';
  }).finally(() => {
    if (transition === desktopTransition) desktopTarget = undefined;
  });
}

function actionsWithQuotes() {
  const quoteBooks = mergeLocalizedQuotes(actionIds, builtInQuotes, localizedQuotes, readJson(customQuotesPath));
  const { states, ambient } = quoteBooks.en;
  return {
    actions: actions.map(action => ({ ...withVideo(videoDirectory, action), quotes: states[action.id] })),
    ambient, quoteBooks
  };
}

const saved = readJson(settingsPath);
let preferences = {
  petCount: Number.isSafeInteger(saved?.petCount) && saved.petCount >= 0 ? saved.petCount : 0
};
const contextSource = createContextSource({ pollMs: 750 });
const hostAppDataDir = findHostAppDataDir();
const conversationBubbles = createConversationBubbles();
const sleepTaps = createSleepTaps();
const petPokes = createPetPokes();
let visibleConversation;
let sleepyTapCount = 0;
const noticeStream = randomUUID();
let noticeId = 0;
const clips = createClipPlayback();
let finishedReset;
let finishedError;
let lastWorkAt = 0;

function announce(bubbles, event, now, language) {
  bubbles.notice = { ...event, language, id: ++noticeId, expiresAt: now + bubbleDurationMs };
  bubbles.readyAt = now + minDisplayMs;
}
let manualOneShot;

let resetUntil = 0;
let quota = emptyQuota;
let lastAvailableQuota = emptyQuota;
let activeCount = 0;
let quotaRequest;
let quotaRefreshQueued = false;
let lastActivity = Date.now();
let lastBusy = 0;
let quotaUpdatedAt = 0;
let quotaChecked = false;
const resetMs = 8000;

const storedQuota = readJson(quotaSnapshotPath);
quota = freshQuota(storedQuota?.quota, storedQuota?.quotaUpdatedAt);
if (quota.available) {
  lastAvailableQuota = quota;
  quotaUpdatedAt = storedQuota.quotaUpdatedAt;
  quotaChecked = true;
}

function refreshQuota() {
  if (quotaRequest) {
    quotaRefreshQueued = true;
    return quotaRequest;
  }
  quotaRequest = (async () => {
    do {
      quotaRefreshQueued = false;
      const next = await fetchAgyQuota();
      const now = Date.now();
      if (next.available) {
        if (quotaSignals(lastAvailableQuota, next).reset) resetUntil = now + resetMs;
        quota = lastAvailableQuota = next;
        quotaUpdatedAt = now;
      } else {
        quota = freshQuota(lastAvailableQuota, quotaUpdatedAt, now);
      }
      quotaChecked = true;
      publishQuotaSnapshot();
    } while (quotaRefreshQueued);
  })().finally(() => { quotaRequest = null; });
  return quotaRequest;
}

function refreshConversations(stored = readJson(hookStatePath)) {
  const now = Date.now();
  const count = countRunningHookSessions(stored, now);
  if (count > 0 || activeCount > 0) lastBusy = now;
  activeCount = count;
  publishQuotaSnapshot();
}

function publishQuotaSnapshot() {
  if (!quotaChecked) return;
  try {
    const snapshot = { quota, quotaUpdatedAt, activeCount, lastBusy, resetUntil };
    if (!desktopPet.status().running) {
      const { updatedAt, ...previous } = readJson(quotaSnapshotPath) ?? {};
      if (JSON.stringify(previous) === JSON.stringify(snapshot)) return;
    }
    writeJson(quotaSnapshotPath, { ...snapshot, updatedAt: Date.now() });
  } catch {
    // A storage failure should not interrupt the native pane.
  }
}

function requestedConversation(data) {
  return isConversationId(data?.conversationId) ? data.conversationId
    : (data?.explicitEmpty === true || data?.explicitEmpty === 'true') &&
        (data.conversationId === null || data.conversationId === undefined)
      ? null : undefined;
}

function paneConversation(data) {
  const requested = requestedConversation(data);
  return requested === undefined && isConversationId(app.config?.conversationId) ? app.config.conversationId : requested;
}

let lastContextActivation;

function contextFor(data, hook, now, activate = false) {
  const requestedId = requestedConversation(data);
  const id = paneConversation(data);
  const activeHook = isConversationId(hook?.conversationId) ? hook : hook?.contextActivity;
  const selected = id === undefined ? readActiveConversation(undefined, undefined, now) : id;
  const target = contextSource.select(selected, activeHook, hostAppDataDir);
  const activity = activeHook?.eventId ?? activeHook?.updatedAt;
  const activatedAt = data?.activatedAt ?? now;
  const newActivation = activate && (lastContextActivation?.id !== id ||
    lastContextActivation?.activatedAt !== activatedAt);
  const context = contextSource.read(target, activity, { force: newActivation });
  try {
    const foreground = activate && reportVisibleConversation({
      conversationId: id, explicitEmpty: requestedId === null,
      activatedAt, appDataDir: target.appDataDir
    }, undefined, now);
    if (foreground) lastContextActivation = { id, activatedAt };
    // An inactive pane may render its own context without replacing the desktop's copy.
    const leasedId = readActiveConversation(undefined, undefined, now);
    const mayPublish = foreground ? leasedId === id : id === undefined && leasedId === undefined;
    const stored = mayPublish && readContextSnapshot(undefined, now);
    if (mayPublish && context.etag && (stored?.context.etag !== context.etag ||
        stored?.appDataDir !== target.appDataDir || stored?.activity !== activity)) {
      writeContextSnapshot({ context, appDataDir: target.appDataDir, activity }, undefined, now);
    }
  } catch {
    // The sidebar remains usable if shared runtime storage is unavailable.
  }
  return context;
}

function snapshot(data, now = Date.now(), announceEvents = true, context) {
  clips.expire(now);
  const pane = paneConversation(data);
  const foreground = pane === undefined ? readActiveConversation(undefined, undefined, now) : pane;
  const hook = readHookState(undefined, undefined, now, foreground);
  const conversation = foreground === undefined ? hook?.conversationId : foreground;
  if (conversation !== visibleConversation) {
    manualOneShot = undefined;
    visibleConversation = conversation;
    schedulePose = createPoseScheduler();
    sleepTaps.reset();
    petPokes.reset();
    lastWorkAt = 0;
  }
  const bubbles = conversationBubbles(conversation);
  const hookWork = leasedWork(hook, now);
  const hookOneShot = hookOneShots.resolve(hook, now);
  const stoppedWithError = hook?.event === 'Stop' && hook.state === 'error' && now - hook.updatedAt < 6000;
  const activityAt = Math.max(lastActivity, lastWorkAt, foreground === undefined ? lastBusy : 0, hook?.updatedAt || 0);
  const presentation = readUnifiedConfig();
  const { petCount } = preferences;
  const pinned = presentation.pinned ?? 'idle';
  const settings = {
    autoMode: presentation.autoMode, sfxEnabled: presentation.sfxEnabled, showBubble: presentation.showBubble,
    quietBubbles: presentation.quietBubbles, showQuota: presentation.showSidecarQuotaCard
  };
  const { language } = presentation;
  if (bubbles.notice && (bubbles.notice.language !== language ||
      !settings.showBubble && !bubbles.notice.interactive)) bubbles.notice = undefined;
  const currentQuota = freshQuota(quota, quotaUpdatedAt, now);
  const quotaLow = quotaSignals(emptyQuota, currentQuota).low;
  const globalBusy = foreground === undefined && activeCount > 0;
  const followTask = settings.autoMode || pinned === 'sleeping' && Boolean(hookWork);
  const error = followTask && hook?.errorUntil > now;
  let state = 'idle';
  if (!followTask) state = pinned;
  else if (error && finishedError !== hook.errorUntil) state = 'error';
  else if (hookOneShot) state = hookOneShot.state;
  else if (resetUntil > now && finishedReset !== resetUntil) state = 'reset_hype';
  else if (hookWork || (!stoppedWithError && globalBusy)) state = hookWork || 'thinking';
  else if (!clips.active) state = idleState(now, activityAt, true, quotaLow);
  const work = followTask ? hookWork || (globalBusy && !stoppedWithError ? 'thinking' : null)
    : isWorking(pinned) ? pinned : null;
  const poke = petPokes.resolve(work, now);
  if (followTask && work) lastWorkAt = now;
  const completion = settings.autoMode
    ? completionCue(state, state === 'reset_hype' ? resetUntil : hook?.eventId, !!hookOneShot?.token) : null;
  const taskState = work || hookOneShot?.token || ['error', 'reset_hype', 'sleeping'].includes(state);
  const announcement = bubbles.nextEvent({
    state: settings.autoMode && taskState ? state : 'idle',
    eventId: hook?.eventId,
    turnId: settings.autoMode && hookWork ? hook.turnId : undefined,
    bubbleEvents: settings.autoMode ? hook?.bubbleEvents : undefined,
    quotaLow, activityAt,
    idleEligible: settings.autoMode && !clips.active && !manualOneShot
  }, now, settings.quietBubbles, {
    enabled: settings.showBubble,
    ready: !poke?.token && announceEvents && now >= bubbles.readyAt
  });
  if (announcement) announce(bubbles, { action: announcement.id, text: announcement.text, ambient: announcement.ambient }, now, language);
  const autoPose = schedulePose(state, now, {
    work: followTask && isWorking(state) ? work : null, immediate: !followTask,
    recovering: isWorkRecovering(hook, now)
  });
  if (manualOneShot?.until <= now || error) manualOneShot = undefined;
  if (error) petPokes.reset();
  let candidate;
  if (error && finishedError !== hook.errorUntil) {
    const until = hook.errorUntil;
    candidate = { id: 'error', key: 'error:' + until, complete: () => { finishedError = until; } };
  } else if (poke && !error) {
    candidate = { id: poke.id, key: poke.token, complete: () => petPokes.finish(poke.token) };
  } else if (manualOneShot) {
    const manual = manualOneShot;
    candidate = { id: manual.id, key: manual, complete: () => {
      if (manualOneShot === manual) manualOneShot = undefined;
    } };
  } else if (settings.autoMode && state === hookOneShot?.state && hookOneShot.token) {
    const { token } = hookOneShot;
    candidate = { id: state, key: 'hook:' + token, complete: () => hookOneShots.finish(token) };
  } else if (state === 'reset_hype' && settings.autoMode) {
    const reset = resetUntil;
    candidate = { id: state, key: 'reset:' + reset, complete: () => { finishedReset = reset; } };
  } else if (settings.autoMode && !taskState && state === autoPose) {
    const key = idleState.clipKey(autoPose);
    if (key !== undefined) {
      candidate = { id: autoPose, key: 'ambient:' + key, ambientVideo: idleState.isVideo(autoPose),
        complete: at => idleState.finish(autoPose, at, key) };
    }
  }
  const clip = clips.resolve(candidate, now, {
    interrupt: candidate?.id === 'error' && clips.active?.key !== candidate.key ||
      poke?.id === 'pout_turn' && ['sweat', 'petting'].includes(clips.active?.id)
  });
  state = clip?.id ?? (candidate && candidate.id === autoPose ? 'idle' : autoPose);
  if (state !== 'sleeping') {
    sleepTaps.reset();
    if (bubbles.notice?.dream) bubbles.notice = undefined;
  }
  return {
    state, work, pinned, petCount, sleepyTapCount, settings, activeCount,
    conversationId: conversation, noticeStream,
    notice: bubbles.notice?.expiresAt > now ? bubbles.notice : null,
    language, display: presentation, completion, showContext: presentation.showSidecarContextCard,
    update: updates.available(presentation.checkUpdates),
    context: context ?? contextFor(data, hook, now),
    oneShotToken: clip?.token,
    ambientVideo: clip?.ambientVideo === true,
    desktopPet: desktopStatus(),
    desktopSide: presentation.side,
    quotaSelection: presentation.quotaSelection,
    quota: {
      available: currentQuota.available,
      groups: quotaGroups.map(({ name, entries }) => ({
        name,
        rows: entries.map(({ id, period }) => {
          const pool = quotaPool(currentQuota, id);
          return {
            id, period,
            fraction: pool?.fraction ?? null,
            percentage: pool ? formatPercent(pool.fraction) : '—',
            countdown: formatCountdown(pool?.resetTime, now, language)
          };
        })
      }))
    },
    hook: hook && {
      tool: hook.errorUntil > now ? hook.errorTool : hook.tool,
      event: hook.event, eventId: hook.eventId, updatedAt: hook.updatedAt, welcome: hook.welcome && hook.until > now,
      relevant: Boolean(hookWork) || hook.errorUntil > now
    }
  };
}

function save(patch) {
  // Migrate shared keys before replacing the old sidebar preferences.
  readUnifiedConfig();
  const next = { ...preferences, ...patch };
  writeJson(settingsPath, next);
  preferences = next;
}

function interact() {
  lastActivity = Date.now();
  return lastActivity;
}

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.webm': 'video/webm'
};
const noStore = { 'Cache-Control': 'no-store' };

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, contentType: mime['.json'], headers: noStore });
}

function staticFile(file) {
  return () => {
    try {
      return new Response(readFileSync(new URL(file, import.meta.url)), {
        contentType: mime[extname(file)], headers: noStore
      });
    } catch {
      return new Response('Not found', { status: 404, headers: noStore });
    }
  };
}

function browserAppBundle() {
  const strip = src => src
    .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/gm, '');
  return () => {
    try {
      const parts = ['i18n.mjs', 'quotes.mjs', 'sfx.mjs', '../../scripts/context-display.mjs',
        '../../desktop/quote-throttle.mjs', 'app.js']
        .map(file => strip(readFileSync(new URL('./' + file, import.meta.url), 'utf8')));
      const body = '(() => {\n"use strict";\n' + parts.join('\n') + '\n})();\n';
      return new Response(body, { contentType: mime['.js'], headers: noStore });
    } catch {
      return new Response('Not found', { status: 404, headers: noStore });
    }
  };
}

app.page('/', staticFile('./index.html'));
app.api('/app.js', browserAppBundle(), 'GET');
for (const file of ['styles.css', 'quotes.mjs', 'i18n.mjs', 'sfx.mjs']) {
  app.api('/' + file, staticFile('./' + file), 'GET');
}
app.api('/actions.json', () => jsonResponse(actionsWithQuotes().actions), 'GET');
app.api('/api/actions', () => jsonResponse(actionsWithQuotes()), 'GET');

// The SDK uses exact paths. Register only known files, including frames that
// may arrive after the sidecar starts, and keep runtime files outside this list.
const frames = new Set(['idle_01.png', ...actions.flatMap(action => action.frames)]);
for (const frame of frames) {
  if (/^[a-z0-9_-]+\.png$/.test(frame)) {
    app.api('/assets/states/' + frame, staticFile('../../assets/states/' + frame), 'GET');
  }
}
for (const id of actionIds) {
  const name = id + '.webm';
  if (!/^[\w-]+\.webm$/i.test(name)) continue;
  app.api('/assets/videos/' + name, () => {
    const path = resolveVideo(videoDirectory, name);
    try {
      if (path) return new Response(readFileSync(path), { contentType: mime['.webm'], headers: noStore });
    } catch {
      // An asset may be removed while the sidecar is running.
    }
    return new Response('Not found', { status: 404, headers: noStore });
  }, 'GET');
}
app.api('/assets/logo.png', staticFile('../../assets/logo.png'), 'GET');
app.api('/api/state', data => snapshot(data), 'GET');
app.api('/api/conversation/visible', data => {
  const now = Date.now();
  return snapshot(data, now, true, contextFor(data, readHookState(undefined, undefined, now, paneConversation(data)), now, true));
}, 'POST');
function saveShared(data, patch) {
  if (!setUnifiedConfig(patch)) return jsonResponse({ error: 'Invalid setting or storage busy.' }, 400);
  const config = readUnifiedConfig();
  if (displayKeys.some(key => Object.hasOwn(patch, key))) reconcileDesktop(config);
  if (patch.checkUpdates === true) void updates.check();
  return snapshot(data);
}

app.api('/api/updates/check', async () => jsonResponse(await updates.check(true)), 'POST');
app.api('/api/updates/dismiss', data => {
  if (!updates.dismiss(data?.version)) return jsonResponse({ error: 'Could not save the dismissal.' }, 409);
  return snapshot(data);
}, 'POST');

app.api('/api/desktop-pet/toggle', data => {
  const current = readUnifiedConfig();
  const mask = desktopMask(current);
  const startConfigured = mask && !desktopStatus().active;
  const now = Date.now();
  // Publish before restoring the desktop mask or spawning Electron.
  const context = (startConfigured || !mask || !current.showPet) &&
    contextFor(data, readHookState(undefined, undefined, now, paneConversation(data)), now, true);
  let saved = true;
  if (startConfigured) {
    if (!current.showPet) saved = setUnifiedConfig({ showPet: true });
  } else if (mask && !current.showPet) {
    saved = setUnifiedConfig({ showPet: true });
  } else {
    saved = toggleDesktopMask();
    if (saved && !mask && !readUnifiedConfig().showPet) {
      saved = setUnifiedConfig({ showPet: true });
    }
  }
  if (!saved) {
    return jsonResponse({ error: 'Could not save desktop visibility.' }, 409);
  }
  reconcileDesktop(readUnifiedConfig());
  return snapshot(data, now, true, context || undefined);
}, 'POST');
app.api('/api/desktop-pet/side', data => saveShared(data, { side: data?.side }), 'POST');
app.api('/api/presentation', data => saveShared(data, { [data?.key]: data?.value }), 'POST');
app.api('/api/context/visibility', data => saveShared(data, { showContextRing: data?.visible }), 'POST');
app.api('/api/quota/selection', data => saveShared(data, { quotaSelection: data?.id }), 'POST');
app.api('/api/desktop-pet/toy', data => {
  const { kind } = data ?? {};
  const config = readUnifiedConfig();
  if (![null, 'feather', 'yarn'].includes(kind) || (kind && !config.showPet)) {
    return jsonResponse({ error: 'Choose a toy while the desktop pet is visible.' }, 400);
  }
  writeJson(desktopToyPath, { kind, id: randomUUID(), requestedAt: Date.now() });
  if (kind) reconcileDesktop(config);
  return snapshot(data);
}, 'POST');
app.api('/api/action/finished', data => {
  const { token } = data;
  const now = Date.now();
  clips.finish(token, now);
  return snapshot(data, now);
});
app.api('/api/activity', data => snapshot(data, interact()));
app.api('/api/action', data => {
  const { action } = data;
  if (action === 'pet') {
    const now = Date.now();
    const current = snapshot(data, now, false);
    const bubbles = conversationBubbles(current.conversationId);
    if (current.state === 'sleeping' && !sleepTaps.tap(now)) {
      sleepyTapCount++;
      announce(bubbles, { action: 'sleeping', interactive: true, dream: true }, now, current.language);
      return snapshot(data, now, false);
    }
    const reaction = petPokes.react(current.work, now, current.language);
    if (!reaction) return current;
    if (reaction.id === 'petting') {
      save({ petCount: preferences.petCount + 1 });
      announce(bubbles, { action: 'petting', interactive: true }, now, current.language);
    } else {
      const text = reaction.reason
        ? (localizedQuotes[current.language] ?? builtInQuotes).pout[reaction.reason] : reaction.text;
      announce(bubbles, { action: reaction.id, text, interactive: true }, now, current.language);
    }
    return { ...snapshot(data, interact(), false), sfxCue: reaction.id === 'petting' ? 'pet' : 'poke' };
  } else if (oneShotIds.has(action)) {
    petPokes.reset();
    manualOneShot = { id: action, until: Date.now() + oneShotMs };
    clips.cancel(Date.now());
  } else if (action === 'auto' || actionIds.includes(action)) {
    manualOneShot = undefined;
    if (!setUnifiedConfig({ autoMode: action === 'auto', pinned: action === 'auto' ? null : action })) {
      return jsonResponse({ error: 'Could not save the action.' }, 409);
    }
    petPokes.reset();
    clips.cancel(Date.now());
  } else {
    return new Response('{"error":"Unknown action"}', {
      status: 400, contentType: mime['.json']
    });
  }
  return { ...snapshot(data, interact()), sfxCue: soundForAction(action) };
});
app.api('/api/settings', data => {
  const { autoMode, showQuota, showBubble, quietBubbles, sfxEnabled } = data ?? {};
  const patch = Object.fromEntries(Object.entries({
    autoMode, showSidecarQuotaCard: showQuota, showBubble, quietBubbles, sfxEnabled
  }).filter(([, value]) => typeof value === 'boolean'));
  return Object.keys(patch).length ? saveShared(data, patch) : snapshot(data, interact());
});
app.api('/api/quota/refresh', async data => {
  interact();
  await refreshQuota();
  return snapshot(data);
});
const transcriptCache = new Map();
app.api('/api/conversations', async () => jsonResponse(await listLiveConversations({ transcriptCache })), 'GET');
app.api('/api/conversations/reply', async data => {
  const result = await sendQuickReply({
    conversationId: data?.conversationId,
    prompt: data?.prompt,
    cwd: data?.cwd
  });
  return jsonResponse(result, result.ok ? 200 : 400);
}, 'POST');
app.api('/api/conversations/new', async data => {
  const result = await startQuickChat({
    prompt: data?.prompt,
    cwd: data?.cwd,
    projectId: data?.projectId
  });
  return jsonResponse(result, result.ok ? 200 : 400);
}, 'POST');
app.api('/api/approvals/decide', data => {
  const ok = writeApprovalDecision(data?.id, data?.decision, data?.reason);
  return jsonResponse({ ok }, ok ? 200 : 400);
}, 'POST');

let lastStopId = readJson(hookStatePath)?.lastStopEvent?.id;

await app.run();
watchFile(quotaRefreshPath, { interval: 1000, persistent: false }, current => {
  if (current.mtimeMs) void refreshQuota();
});
watchFile(hookStatePath, { interval: 500, persistent: false }, () => {
  const stored = readJson(hookStatePath);
  refreshConversations(stored);
  const stopId = stored?.lastStopEvent?.id;
  if (stopId && stopId !== lastStopId) {
    lastStopId = stopId;
    void refreshQuota();
  }
});
refreshConversations();
void refreshQuota();
setInterval(refreshQuota, quotaRefreshIntervalMs).unref();
setInterval(refreshConversations, 5000).unref();
void updates.check();
setInterval(() => void updates.check(), quotaRefreshIntervalMs).unref();
