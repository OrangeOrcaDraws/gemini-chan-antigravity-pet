import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, watchFile, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { languages, normalizeLanguage } from '../sidecars/gemini_chan/i18n.mjs';
import { isQuotaSelection } from '../sidecars/gemini_chan/quota.mjs';
import { leasedWork } from './pose-scheduler.mjs';

// Use the same home-relative path in both processes. Plugin hooks and sidecars
// receive different environment variables from the host.
const runtime = process.env.GEMINI_CHAN_DATA_DIR || join(homedir(), '.antigravity-gemini-chan');
export const hookStatePath = join(runtime, 'state.json');
export const settingsPath = join(runtime, 'settings.json');
export const quotaSelectionPath = join(runtime, 'quota-selection.json');
export const updateCachePath = join(runtime, 'update-cache.json');
export const unifiedConfigPath = join(runtime, 'unified-config.json');
export const desktopToyPath = join(runtime, 'desktop-toy.json');
const activeConversationPath = join(runtime, 'active-conversation.json');
export const desktopSettingsPath = join(runtime, 'desktop-settings.json');
export const customQuotesPath = join(runtime, 'custom-quotes.json');
export const quotaSnapshotPath = join(runtime, 'quota-snapshot.json');
export const contextSnapshotPath = join(runtime, 'context-snapshot.json');
export const quotaRefreshPath = join(runtime, 'quota-refresh.json');
export const desktopLauncherPath = join(runtime, 'desktop-launcher.json');
export const desktopPidPath = join(runtime, 'desktop-pet.pid');
export const desktopQuitPath = join(runtime, 'desktop-pet-quit.json');
export const desktopRuntimeDir = join(runtime, 'desktop-runtime');
export const pendingApprovalsPath = join(runtime, 'pending-approvals.json');
export const approvalDecisionsDir = join(runtime, 'approval-decisions');
export const agentApiPathFile = join(runtime, 'agentapi-path');

export function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

const sessionExpiryMs = 30 * 60_000;
const sessionLimit = 20;

function activeSessions(stored, now) {
  const entries = stored?.sessions ? Object.entries(stored.sessions)
    : stored ? [[isConversationId(stored.conversationId) ? stored.conversationId : '', stored]] : [];
  return entries.filter(([id, state]) => (id === '' || isConversationId(id)) &&
    Number.isFinite(state?.updatedAt) && now - state.updatedAt < sessionExpiryMs)
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt);
}

export function countRunningHookSessions(stored, now = Date.now()) {
  return activeSessions(stored, now).filter(([, state]) =>
    state.updatedAt <= now && leasedWork(state, now)).length;
}

export function readHookState(path = hookStatePath, activePath, now = Date.now(), requestedId) {
  const stored = readJson(path);
  const id = requestedId === undefined ? readActiveConversation(activePath, undefined, now) : requestedId;
  if (id === null) return null;
  const sessions = new Map(activeSessions(stored, now));
  if (id !== undefined) return sessions.get(id) ?? null;
  const latest = stored?.latestConversationId ?? stored?.conversationId;
  if (stored?.sessions && latest === null) return sessions.get('') ?? sessions.values().next().value ?? null;
  return sessions.get(latest ?? '') ?? sessions.values().next().value ?? null;
}

export function readHookSessions(path = hookStatePath, now = Date.now()) {
  const stored = readJson(path);
  return activeSessions(stored, now)
    .map(([id, state]) => ({ ...state, conversationId: id || state.conversationId || null }))
    .sort((a, b) => {
      const aWait = a.waitingApproval?.expiresAt > now ? 1 : 0;
      const bWait = b.waitingApproval?.expiresAt > now ? 1 : 0;
      if (aWait !== bWait) return bWait - aWait;
      const aRun = leasedWork(a, now) ? 1 : 0;
      const bRun = leasedWork(b, now) ? 1 : 0;
      if (aRun !== bRun) return bRun - aRun;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
}

export function updateHookState(conversationId, update, now = Date.now()) {
  return withFileLock(hookStatePath, () => {
    const stored = readJson(hookStatePath);
    const entries = new Map(activeSessions(stored, now));
    const id = isConversationId(conversationId) ? conversationId : '';
    const state = update(entries.get(id));
    if (!state) return;
    entries.delete(id);
    const { lastStopEvent, ...session } = state;
    const recent = [[id, session], ...entries]
      .sort(([, a], [, b]) => Number(Boolean(leasedWork(b, now))) - Number(Boolean(leasedWork(a, now))))
      .slice(0, sessionLimit);
    writeJson(hookStatePath, {
      lastStopEvent: lastStopEvent ?? stored?.lastStopEvent,
      latestConversationId: id || recent.find(([key]) => key)?.[0] || null,
      sessions: Object.fromEntries(recent)
    });
  });
}

export function isDesktopSide(side) {
  return side === 'left' || side === 'right';
}

export const displayKeys = ['showPet', 'showQuotaRing', 'showContextRing'];
export const desktopScales = [0.6, 0.8, 1, 1.2, 1.4];
const displayModes = ['always', 'click', 'hidden'];
const isDisplayMode = value => displayModes.includes(value);
const allDesktopItems = (1 << displayKeys.length) - 1;
const booleanDefaults = {
  showPet: true, showQuotaRing: true, showContextRing: true,
  sfxEnabled: false, showBubble: true, quietBubbles: true, alwaysOnTop: true, quickApproveEnabled: false,
  showSidecarDesktopControls: true, showSidecarContextCard: true, showSidecarQuotaCard: true, checkUpdates: true, autoMode: true
};
const pinnableActions = new Set(JSON.parse(readFileSync(new URL('../sidecars/gemini_chan/actions.json', import.meta.url), 'utf8'))
  .filter(action => action.oneShot !== true).map(action => action.id));
const validators = {
  ...Object.fromEntries(Object.keys(booleanDefaults).map(key => [key, value => typeof value === 'boolean'])),
  language: value => Object.hasOwn(languages, value),
  side: isDesktopSide,
  scale: value => desktopScales.includes(value),
  quotaSelection: isQuotaSelection,
  pinned: value => value === null || pinnableActions.has(value),
  contextRingMode: value => value === 'percent' || value === 'tokens',
  hubPillDisplay: isDisplayMode
};
const lockWait = new Int32Array(new SharedArrayBuffer(4));

export function desktopMask(config) {
  return displayKeys.reduce((mask, key, index) => mask | (config[key] ? 1 << index : 0), 0);
}

function normalizeConfig(data) {
  const visibility = Object.fromEntries(Object.entries(booleanDefaults).map(([key, fallback]) =>
    [key, typeof data?.[key] === 'boolean' ? data[key] : fallback]));
  const mask = desktopMask(visibility);
  const savedMask = data?.lastActiveDesktopMask;
  return {
    ...visibility,
    hubPillDisplay: isDisplayMode(data?.hubPillDisplay) ? data.hubPillDisplay : 'click',
    pinned: pinnableActions.has(data?.pinned) ? data.pinned : null,
    lastActiveDesktopMask: mask || (Number.isInteger(savedMask) && savedMask > 0 && savedMask <= allDesktopItems
      ? savedMask : allDesktopItems),
    language: normalizeLanguage(data?.language),
    side: isDesktopSide(data?.side) ? data.side : 'left',
    scale: validators.scale(data?.scale) ? data.scale : 1,
    quotaSelection: isQuotaSelection(data?.quotaSelection) ? data.quotaSelection : 'gemini:5h',
    contextRingMode: validators.contextRingMode(data?.contextRingMode) ? data.contextRingMode : 'percent',
    revision: Number.isSafeInteger(data?.revision) && data.revision > 0 ? data.revision : 1
  };
}

function migrateConfig(path, legacyDesktop, stored) {
  const directory = dirname(path);
  const presentation = readJson(join(directory, 'presentation.json'));
  const desktop = readJson(join(directory, 'desktop-settings.json')) ?? legacyDesktop;
  const sidebarData = readJson(join(directory, 'settings.json'));
  const sidebar = sidebarData?.settings;
  const sidebarPinned = sidebar?.autoMode === false && pinnableActions.has(sidebarData?.pinned);
  const quota = readJson(join(directory, 'quota-selection.json'))?.id;
  return normalizeConfig({
    ...desktop, ...presentation,
    autoMode: !sidebarPinned && desktop?.lockAction !== true,
    pinned: sidebarPinned ? sidebarData.pinned : desktop?.lockAction ? desktop.pinned : null,
    showContextRing: presentation?.showContextRing ?? desktop?.showContextRing ??
      readJson(join(directory, 'context-ring.json'))?.visible,
    language: presentation?.language ?? desktop?.language ?? sidebar?.language,
    sfxEnabled: presentation?.sfxEnabled ?? desktop?.sfxEnabled ?? sidebar?.sfxEnabled,
    showBubble: desktop?.showBubble ?? sidebar?.showBubble,
    quietBubbles: desktop?.quietBubbles ?? sidebar?.quietBubbles,
    showSidecarQuotaCard: sidebar?.showQuota,
    quotaSelection: isQuotaSelection(quota) ? quota : desktop?.quotaWindow === '7d' ? 'gemini:weekly' : 'gemini:5h',
    ...stored
  });
}

function sameLock(lock, owner) {
  const current = statSync(lock, { throwIfNoEntry: false });
  return current?.ino === owner.ino && current.dev === owner.dev;
}

function isWindowsLockContention(error) {
  return process.platform === 'win32' && ['EACCES', 'EPERM', 'EBUSY'].includes(error.code);
}

function reclaimLock(lock) {
  try {
    const owner = statSync(lock);
    const [pid, writtenAt] = readFileSync(lock, 'utf8').split(':').map(Number);
    let stale = Date.now() - (writtenAt > 0 ? writtenAt : owner.mtimeMs) > 2000;
    if (!stale && Number.isSafeInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); }
      catch (error) { stale = error.code === 'ESRCH'; }
    }
    if (stale && sameLock(lock, owner)) unlinkSync(lock);
  } catch (error) {
    if (error.code !== 'ENOENT' && !isWindowsLockContention(error)) throw error;
  }
}

export function withFileLock(path, write) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = path + '.lock';
  let fd;
  const start = Date.now();
  for (;;) {
    try {
      fd = openSync(lock, 'wx', 0o600);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST' && !isWindowsLockContention(error)) throw error;
      const waited = Date.now() - start;
      if (waited > 50) reclaimLock(lock);
      if (waited > 150) return false;
      Atomics.wait(lockWait, 0, 0, 5);
    }
  }
  const owner = fstatSync(fd);
  try {
    writeFileSync(fd, process.pid + ':' + Date.now());
    return write();
  } finally {
    closeSync(fd);
    try {
      if (sameLock(lock, owner)) unlinkSync(lock);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

export function readUnifiedConfig(path = unifiedConfigPath, legacyDesktop) {
  const stored = readJson(path);
  const ready = config => config && Object.hasOwn(config, 'autoMode') && Object.hasOwn(config, 'pinned');
  if (ready(stored)) return normalizeConfig(stored);
  const migrated = migrateConfig(path, legacyDesktop, stored);
  try {
    return withFileLock(path, () => {
      const existing = readJson(path);
      if (ready(existing)) return normalizeConfig(existing);
      const next = existing ? migrateConfig(path, legacyDesktop, existing) : migrated;
      writeJson(path, next);
      return next;
    }) || migrateConfig(path, legacyDesktop, readJson(path));
  } catch {
    return migrated;
  }
}

export function watchUnifiedConfig(onChange, path = unifiedConfigPath) {
  let signature;
  let config;
  function read(force = false) {
    const stat = statSync(path, { throwIfNoEntry: false });
    const next = stat && `${stat.ino}:${stat.mtimeMs}`;
    if (force || !config || !stat || next !== signature) {
      signature = next;
      config = readUnifiedConfig(path);
    }
    return config;
  }

  const watcher = watchFile(path, { interval: 100, persistent: false }, () => onChange(read(true)));
  return { read, close: () => watcher.stop() };
}

function changeConfig(path, change) {
  return withFileLock(path, () => {
    const stored = readJson(path);
    const current = stored && Object.hasOwn(stored, 'pinned') ? normalizeConfig(stored) : migrateConfig(path, undefined, stored);
    const next = change(current);
    if (stored && Object.keys(next).every(key => next[key] === current[key])) return true;
    writeJson(path, normalizeConfig({ ...current, ...next, revision: stored ? current.revision + 1 : current.revision }));
    return true;
  });
}

export function setUnifiedConfig(patch, path = unifiedConfigPath) {
  const entries = Object.entries(patch ?? {});
  if (!entries.length || !entries.every(([key, value]) => Object.hasOwn(validators, key) && validators[key](value))) {
    return false;
  }
  return changeConfig(path, () => patch);
}

export function toggleDesktopMask(path = unifiedConfigPath) {
  return changeConfig(path, current => {
    const mask = desktopMask(current) ? 0 : current.lastActiveDesktopMask;
    return Object.fromEntries(displayKeys.map((key, index) => [key, Boolean(mask & (1 << index))]));
  });
}

export function readDesktopSide(path = desktopSettingsPath) {
  return readUnifiedConfig(path === desktopSettingsPath ? unifiedConfigPath : join(dirname(path), 'unified-config.json'),
    path === desktopSettingsPath ? undefined : readJson(path)).side;
}

export function setDesktopSide(side, path = desktopSettingsPath) {
  if (path !== desktopSettingsPath) readDesktopSide(path);
  return setUnifiedConfig({ side }, path === desktopSettingsPath ? unifiedConfigPath : join(dirname(path), 'unified-config.json'));
}

export function readQuotaSelection(legacy) {
  return readUnifiedConfig(unifiedConfigPath, legacy).quotaSelection;
}

export function setQuotaSelection(id) {
  return setUnifiedConfig({ quotaSelection: id });
}

function presentationStore(path) {
  return path && basename(path) === 'presentation.json' ? join(dirname(path), 'unified-config.json') : path;
}

export function readPresentation(path) {
  const config = readUnifiedConfig(presentationStore(path));
  return Object.fromEntries([...displayKeys, 'language', 'sfxEnabled'].map(key => [key, config[key]]));
}

export function setPresentation(key, value, path) {
  return setUnifiedConfig({ [key]: value }, presentationStore(path));
}

export function readContextRing() {
  return readPresentation().showContextRing;
}

export function setContextRing(visible) {
  return setPresentation('showContextRing', visible);
}

export function isConversationId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 128 && !/[^a-zA-Z0-9_-]/.test(id);
}

const foregroundLeaseMs = 5000;

function hasFreshLease(active, now) {
  const age = now - active?.updatedAt;
  return Number.isFinite(active?.activatedAt) && age >= 0 && age < foregroundLeaseMs;
}

export function readActiveConversation(path = activeConversationPath, hook, now = Date.now()) {
  const active = readJson(path);
  const id = active?.conversationId;
  if (hasFreshLease(active, now) &&
      (isConversationId(id) || (id === null && active.explicitEmpty === true))) return id;
  return isConversationId(hook?.conversationId) ? hook.conversationId : undefined;
}

export function readConversationAppData(path = activeConversationPath) {
  const host = readJson(path)?.appDataDir;
  return typeof host === 'string' && isAbsolute(host) ? host : undefined;
}

export function reportVisibleConversation(report, path = activeConversationPath, now = Date.now()) {
  const { conversationId, explicitEmpty, activatedAt, appDataDir } = report ?? {};
  if (!(isConversationId(conversationId) || (conversationId === null && explicitEmpty === true)) ||
      !Number.isFinite(activatedAt) || activatedAt <= 0) return false;

  const current = readJson(path);
  // Client activation order is compared only within a live lease. Lease
  // freshness itself always uses the server clock, including after sleep.
  if (hasFreshLease(current, now) && (activatedAt < current.activatedAt ||
      (activatedAt === current.activatedAt && conversationId !== current.conversationId))) return false;
  const host = typeof appDataDir === 'string' && isAbsolute(appDataDir) ? appDataDir : current?.appDataDir;
  // UI state polls faster than the existing foreground lease needs renewal.
  if (current?.activatedAt === activatedAt && current.conversationId === conversationId &&
      current.appDataDir === host && now >= current.updatedAt && now - current.updatedAt < 750) return true;
  writeJson(path, {
    conversationId, ...(conversationId === null && { explicitEmpty: true }),
    ...(host && { appDataDir: host }), activatedAt, updatedAt: now
  });
  return true;
}

export function readContextSnapshot(path = contextSnapshotPath, now = Date.now()) {
  const snapshot = readJson(path);
  const age = now - snapshot?.updatedAt;
  if (age >= 0 && age < 2500 && snapshot.context?.etag) return snapshot;
}

export function writeContextSnapshot({ context, appDataDir, activity }, path = contextSnapshotPath, now = Date.now()) {
  writeJson(path, { context, appDataDir, activity, updatedAt: now });
}

export function isApprovalId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(id);
}

function isLiveHookPid(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function filterPendingApprovals(entries, now) {
  return (Array.isArray(entries) ? entries : [])
    .filter(item => item && isApprovalId(item.id) && Number.isFinite(item.expiresAt) && item.expiresAt > now && isLiveHookPid(item.hookPid))
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

export function readPendingApprovals(path = pendingApprovalsPath, now = Date.now()) {
  const stored = readJson(path);
  return filterPendingApprovals(stored?.items ?? stored, now);
}

export function upsertPendingApproval(entry, path = pendingApprovalsPath, now = Date.now()) {
  if (!entry || !isApprovalId(entry.id) || !Number.isFinite(entry.expiresAt) || entry.expiresAt <= now) return false;
  return withFileLock(path, () => {
    const existing = readPendingApprovals(path, now).filter(item => item.id !== entry.id);
    existing.push({ ...entry, createdAt: entry.createdAt ?? now });
    writeJson(path, { items: filterPendingApprovals(existing, now), updatedAt: now });
    return true;
  });
}

export function removePendingApproval(id, path = pendingApprovalsPath, now = Date.now()) {
  if (!isApprovalId(id)) return false;
  return withFileLock(path, () => {
    const existing = readPendingApprovals(path, now).filter(item => item.id !== id);
    writeJson(path, { items: existing, updatedAt: now });
    return true;
  });
}

export function writeApprovalDecision(id, decision, reason, dir = approvalDecisionsDir, pendingPath = pendingApprovalsPath) {
  if (!isApprovalId(id) || !['approve', 'ask', 'deny'].includes(decision)) return false;
  writeJson(join(dir, id + '.json'), {
    id,
    decision,
    ...(typeof reason === 'string' && reason.trim() ? { reason: reason.trim().slice(0, 240) } : {}),
    decidedAt: Date.now()
  });
  removePendingApproval(id, pendingPath);
  return true;
}

let writeSequence = 0;

export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + process.pid + '.' + Date.now() + '.' + writeSequence++ + '.tmp';
  writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  try {
    renameSync(temporary, path);
  } finally {
    // A successful rename already removed the temporary filename.
    try { unlinkSync(temporary); } catch {}
  }
}
