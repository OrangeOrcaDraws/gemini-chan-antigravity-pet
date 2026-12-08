import { BrowserWindow, Menu, Tray, app, globalShortcut, ipcMain, nativeImage, screen } from 'electron';
import { readFileSync, watchFile } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  desktopMask, desktopPidPath, desktopQuitPath, desktopScales, desktopToyPath, displayKeys, desktopSettingsPath as preferencesPath,
  hookStatePath, isDesktopSide, pendingApprovalsPath, readJson, readUnifiedConfig,
  setUnifiedConfig, watchUnifiedConfig, writeApprovalDecision, writeJson
} from '../scripts/runtime-paths.mjs';
import { listLiveConversations, sendQuickReply, startQuickChat } from '../scripts/conversation-bridge.mjs';
import { clearDesktopRecord, sameDesktopInstance, watchDesktopParent } from '../scripts/desktop-pet.mjs';
import { createCompactionTracker } from '../scripts/context-engine.mjs';
import { contextTokenCount } from '../scripts/context-display.mjs';
import { createActionPlayback, createTokenReward, dragAction, dragInteracts } from './action-playback.mjs';
import { loadCharacter } from './character-loader.mjs';
import { hitsInteractiveRegion } from './hit-test.mjs';
import { baseSize, desktopAnchorPoint, petNearHorizontalEdge, placeDesktopWindow, sidebarWidth } from './layout.mjs';
import { createLogger } from './logger.mjs';
import { characterPack, createAntigravityAdapter } from './adapters/antigravity.mjs';
import { formatQuotaReport } from './quota.mjs';
import { createConversationBubbles, createPetPokes, createSleepTaps, createToyPlay, isWorking } from '../sidecars/gemini_chan/interactions.mjs';
import { bubbleDurationMs, minDisplayMs } from './quote-throttle.mjs';
import { actionLabel, languages, quotaName, t } from '../sidecars/gemini_chan/i18n.mjs';
import { createClipPlayback, oneShotMs } from '../sidecars/gemini_chan/idle.mjs';
import { completionCue, soundForAction } from '../sidecars/gemini_chan/sfx.mjs';
import { quotaEntries } from '../sidecars/gemini_chan/quota.mjs';

const localFile = path => fileURLToPath(new URL(path, import.meta.url));
const log = createLogger(join(dirname(preferencesPath), 'desktop.log'));
const mac = process.platform === 'darwin';
const x11 = process.platform === 'linux';
const visibilityShortcut = 'CommandOrControl+Shift+G';
const sides = [['Left', 'left'], ['Right', 'right']];
const sizeLabels = ['Small (60%)', 'Compact (80%)', 'Normal (100%)', 'Large (120%)', 'Extra Large (140%)'];
const groups = [
  ['Work States', 'work'], ['Reactions & Specials', 'reaction'], ['Chill & Vibes', 'vibe']
];

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (x11) app.commandLine.appendSwitch('ozone-platform', 'x11');
if (!app.requestSingleInstanceLock()) app.quit();
else {
  process.on('uncaughtExceptionMonitor', (error, origin) => log(origin, error));
  process.on('SIGTERM', () => app.quit());
  app.whenReady().then(start).catch(error => {
    log('Desktop pet failed to start', error);
    console.error('Desktop pet failed to start:', error);
    app.exit(1);
  });
}

async function start() {
  let presentation = readUnifiedConfig();
  if (!desktopMask(presentation)) {
    app.quit();
    return;
  }
  const character = loadCharacter(characterPack, log);
  const source = createAntigravityAdapter(character);
  const actions = new Map(character.actions.map(action => [action.id, action]));
  let saved;
  try { saved = JSON.parse(readFileSync(preferencesPath, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') log('Could not read desktop settings', error);
  }
  const settings = {
    lockAction: !presentation.autoMode,
    pinned: presentation.autoMode ? null : presentation.pinned ?? source.idleAction,
    scale: presentation.scale,
    side: presentation.side,
    alwaysOnTop: presentation.alwaysOnTop,
    quietBubbles: presentation.quietBubbles,
    showBubble: presentation.showBubble
  };
  let quotaSelection = presentation.quotaSelection;
  let configMonitor;
  let lastToyRequest;
  let lastCompletion;
  const playback = createActionPlayback(settings, Date.now, { actions: character.actions });
  const conversationBubbles = createConversationBubbles();
  let visibleConversation;
  const petPokes = createPetPokes();
  const clips = createClipPlayback();
  const toy = createToyPlay();
  const sleepTaps = createSleepTaps();
  const trackCompaction = createCompactionTracker();
  const tokenReward = createTokenReward();
  let compactionUntil = 0;
  let finishedReset;
  let finishedError;
  let pendingFeeding = false;
  let compaction;
  let position = Number.isInteger(saved?.position?.x) && Number.isInteger(saved.position.y)
    ? saved.position : null;
  let layoutSide = isDesktopSide(saved?.positionSide) ? saved.positionSide : settings.side;
  let nearEdge = false;
  let drag;
  let patCount = 0;
  let sleepyTapCount = 0;
  let current;
  let currentQuote;
  let quoteId = 0;
  let quoteReadyAt = 0;
  let quotaRowsKey;
  let quotaRows;
  let tray;
  let trayMenuKey;
  let updateTimer;
  const instance = { pid: process.pid, startedAt: Date.now() };
  let exiting = false;
  let rects = [];
  let windowScale;
  let ignoringMouse;
  let hubWindow;
  let stackWindow;
  let hubPollTimer;
  let hubUpdating = false;
  let hubUpdateQueued = false;
  let lastHubStateKey = '';
  let lastStackStateKey = '';
  let lastStackBoundsKey = '';
  let hubOpenedAt = 0;
  let stackRevealed = false;
  let hubFocusSeq = 0;
  let hubFocusState = {};
  const seenApprovalIds = new Set();
  const transcriptCache = new Map();
  const hubSize = { width: 320, height: 336 };
  const stackSize = { width: 312, height: 112 };

  const window = new BrowserWindow({
    ...baseSize, title: character.name, icon: character.logoPath,
    transparent: true, backgroundColor: '#00000000', frame: false, hasShadow: false,
    resizable: false, maximizable: false, fullscreenable: false,
    focusable: false, thickFrame: false, skipTaskbar: true, show: false,
    ...(mac && { type: 'panel', enableLargerThanScreen: true }),
    webPreferences: { preload: localFile('./preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false }
  });
  const page = window.webContents;
  page.on('will-navigate', event => event.preventDefault());
  page.setWindowOpenHandler(() => ({ action: 'deny' }));
  page.on('render-process-gone', (_event, details) => {
    log('render-process-gone', details);
    rects = [];
    endDrag();
  });
  page.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    log('did-fail-load', { code, description, url, isMainFrame });
  });
  page.on('console-message', ({ level, message, sourceId, lineNumber }) => {
    if (level === 'error') log('Renderer error', { message, sourceId, lineNumber });
  });
  window.setMenuBarVisibility(false);
  if (mac) {
    window.setWindowButtonVisibility(false);
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  }
  setAlwaysOnTop();
  setMouseIgnored(true);

  function setAlwaysOnTop() {
    if (settings.alwaysOnTop) {
      window.setAlwaysOnTop(true, 'screen-saver', 1);
      if (hubWindow && !hubWindow.isDestroyed()) hubWindow.setAlwaysOnTop(true, 'screen-saver', 1);
      if (stackWindow && !stackWindow.isDestroyed()) stackWindow.setAlwaysOnTop(true, 'screen-saver', 1);
    } else {
      window.setAlwaysOnTop(false);
      if (hubWindow && !hubWindow.isDestroyed()) hubWindow.setAlwaysOnTop(false);
      if (stackWindow && !stackWindow.isDestroyed()) stackWindow.setAlwaysOnTop(false);
    }
  }

  function setMouseIgnored(value) {
    if (window.isDestroyed() || ignoringMouse === value) return;
    if (value) window.setIgnoreMouseEvents(true, { forward: false });
    else window.setIgnoreMouseEvents(false);
    ignoringMouse = value;
  }

  function syncInput(cursor) {
    if (!window.isDestroyed() && !drag && window.isVisible() && position) {
      setMouseIgnored(!hitsInteractiveRegion(cursor ?? screen.getCursorScreenPoint(), position, windowScale, rects));
    }
  }

  function pushCursor(cursor) {
    if (current?.toy !== 'feather' || !position || !window.isVisible() || page.isCrashed()) return;
    cursor ??= screen.getCursorScreenPoint();
    page.send('pet:cursor', {
      x: (cursor.x - position.x) / windowScale,
      y: (cursor.y - position.y) / windowScale
    });
  }

  function pollInput() {
    if (window.isDestroyed() || !window.isVisible() || drag) return;
    const cursor = screen.getCursorScreenPoint();
    syncInput(cursor);
    if (current?.toy === 'feather') pushCursor(cursor);
  }

  function place(target = position, display, fromSide = layoutSide, fromScale = windowScale) {
    display ??= target
      ? screen.getDisplayNearestPoint(desktopAnchorPoint(target, fromSide, fromScale ?? settings.scale, presentation))
      : screen.getPrimaryDisplay();
    const { x, y, scale, width, height, side } = placeDesktopWindow(target, display.workArea, presentation, fromSide, fromScale);
    window.setBounds({ x, y, width, height });
    const changedSide = layoutSide !== side;
    layoutSide = side;
    if (windowScale !== scale) {
      page.setZoomFactor(scale);
      windowScale = scale;
      page.send('pet:measure');
    }
    const [actualX, actualY] = window.getPosition();
    position = { x: actualX, y: actualY };
    nearEdge = petNearHorizontalEdge(position, layoutSide, windowScale, presentation, display.workArea);
    if (stackWindow && !stackWindow.isDestroyed() && stackWindow.isVisible()) placeStackWindow();
    syncInput();
    return changedSide;
  }

  function save() {
    try {
      writeJson(preferencesPath, { position, positionSide: layoutSide });
    }
    catch (error) { log('Could not save desktop settings', error); }
  }

  function syncConfig(force) {
    const previous = presentation;
    presentation = configMonitor?.read(force) ?? readUnifiedConfig();
    if (previous.revision === presentation.revision) return;
    if (previous.language !== presentation.language || !presentation.showPet ||
        (!presentation.showBubble && !currentQuote?.interactive)) currentQuote = undefined;
    if (previous.showPet && !presentation.showPet) toy.select(null);
    if (previous.side !== presentation.side || previous.scale !== presentation.scale ||
        displayKeys.some(key => previous[key] !== presentation[key])) {
      settings.side = presentation.side;
      settings.scale = presentation.scale;
      place();
    }
    if (previous.autoMode !== presentation.autoMode || previous.pinned !== presentation.pinned) {
      clips.cancel(Date.now());
      playback.setLocked(!presentation.autoMode);
      playback.select(presentation.autoMode ? null : presentation.pinned ?? source.idleAction);
    }
    if (settings.alwaysOnTop !== presentation.alwaysOnTop) {
      settings.alwaysOnTop = presentation.alwaysOnTop;
      setAlwaysOnTop();
    }
    if (previous.hubPillDisplay !== presentation.hubPillDisplay) {
      stackRevealed = false;
      void refreshHub({ allowAutoPopup: false });
    }
    settings.showBubble = presentation.showBubble;
    settings.quietBubbles = presentation.quietBubbles;
    quotaSelection = presentation.quotaSelection;
  }

  function ensureHubWindow() {
    if (hubWindow && !hubWindow.isDestroyed()) return hubWindow;
    hubWindow = new BrowserWindow({
      width: hubSize.width,
      height: hubSize.height,
      title: character.name,
      icon: character.logoPath,
      transparent: true,
      backgroundColor: '#00000000',
      frame: false,
      hasShadow: true,
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: true,
      skipTaskbar: true,
      show: false,
      ...(mac && { type: 'panel', acceptFirstMouse: true }),
      webPreferences: { preload: localFile('./hub-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false }
    });
    hubWindow.setMenuBarVisibility(false);
    if (mac) {
      hubWindow.setWindowButtonVisibility(false);
      hubWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    }
    if (settings.alwaysOnTop) hubWindow.setAlwaysOnTop(true, 'screen-saver', 1);
    const hubPage = hubWindow.webContents;
    hubPage.on('will-navigate', event => event.preventDefault());
    hubPage.setWindowOpenHandler(() => ({ action: 'deny' }));
    hubWindow.on('close', event => {
      if (exiting) return;
      event.preventDefault();
      hubWindow.hide();
      update();
    });
    hubWindow.on('hide', () => update());
    hubWindow.on('show', () => update());
    hubWindow.on('blur', () => {
      if (exiting || Date.now() - hubOpenedAt < 200) return;
      if (hubWindow && !hubWindow.isDestroyed() && hubWindow.isVisible()) {
        hubWindow.hide();
        update();
      }
    });
    void hubWindow.loadFile(localFile('./hub.html'));
    return hubWindow;
  }

  function placeHubWindow() {
    const target = ensureHubWindow();
    const scale = windowScale ?? settings.scale;
    const anchor = position
      ? desktopAnchorPoint(position, layoutSide, scale, presentation)
      : (() => {
          const area = screen.getPrimaryDisplay().workArea;
          return { x: area.x + area.width - 180, y: area.y + area.height - 160 };
        })();
    const workArea = screen.getDisplayNearestPoint(anchor).workArea;
    const sideGap = Math.round(125 * scale);
    const preferredX = layoutSide === 'left'
      ? anchor.x - sideGap - hubSize.width
      : anchor.x + sideGap;
    const x = Math.min(Math.max(Math.round(preferredX), workArea.x + 8), Math.max(workArea.x + 8, workArea.x + workArea.width - hubSize.width - 8));
    const petBottom = (position?.y ?? workArea.y + workArea.height - Math.round(baseSize.height * scale) - 18) + Math.round(baseSize.height * scale);
    const preferredY = petBottom - Math.round(16 * scale) - hubSize.height;
    const y = Math.min(Math.max(Math.round(preferredY), workArea.y + 8), Math.max(workArea.y + 8, workArea.y + workArea.height - hubSize.height - 8));
    target.setBounds({ x, y, width: hubSize.width, height: hubSize.height });
  }

  function ensureStackWindow() {
    if (stackWindow && !stackWindow.isDestroyed()) return stackWindow;
    lastStackBoundsKey = '';
    stackWindow = new BrowserWindow({
      width: stackSize.width,
      height: stackSize.height,
      title: character.name,
      icon: character.logoPath,
      transparent: true,
      backgroundColor: '#00000000',
      frame: false,
      hasShadow: false,
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: false,
      skipTaskbar: true,
      show: false,
      ...(mac && { type: 'panel', acceptFirstMouse: true }),
      webPreferences: { preload: localFile('./stack-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false }
    });
    stackWindow.setMenuBarVisibility(false);
    if (mac) {
      stackWindow.setWindowButtonVisibility(false);
      stackWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    }
    if (settings.alwaysOnTop) stackWindow.setAlwaysOnTop(true, 'screen-saver', 1);
    const stackPage = stackWindow.webContents;
    stackPage.on('will-navigate', event => event.preventDefault());
    stackPage.setWindowOpenHandler(() => ({ action: 'deny' }));
    stackWindow.on('close', event => {
      if (exiting) return;
      event.preventDefault();
      stackWindow.hide();
    });
    void stackWindow.loadFile(localFile('./stack.html'));
    return stackWindow;
  }

  function placeStackWindow() {
    const target = ensureStackWindow();
    const scale = windowScale ?? settings.scale;
    const anchor = position
      ? desktopAnchorPoint(position, layoutSide, scale, presentation)
      : (() => {
          const area = screen.getPrimaryDisplay().workArea;
          return { x: area.x + area.width - 180, y: area.y + area.height - 160 };
        })();
    const workArea = screen.getDisplayNearestPoint(anchor).workArea;
    const width = stackSize.width;
    const height = stackSize.height;
    const x = Math.min(Math.max(Math.round(anchor.x - width / 2), workArea.x + 8), Math.max(workArea.x + 8, workArea.x + workArea.width - width - 8));
    const headTop = (position?.y ?? workArea.y + workArea.height - Math.round(baseSize.height * scale) - 18) + Math.round(24 * scale);
    const preferredY = headTop - height;
    const y = Math.min(Math.max(Math.round(preferredY), workArea.y + 6), Math.max(workArea.y + 6, workArea.y + workArea.height - height - 8));
    const boundsKey = `${x},${y},${width},${height}`;
    if (boundsKey !== lastStackBoundsKey) {
      lastStackBoundsKey = boundsKey;
      target.setBounds({ x, y, width, height });
    }
  }

  function shouldShowStack(payload) {
    if (!window.isVisible() || !payload) return false;
    if (presentation.hubPillDisplay === 'hidden') return false;
    if (payload.waitingCount > 0) return true;
    if (presentation.hubPillDisplay === 'always') return payload.runningCount > 0 || stackRevealed;
    return stackRevealed;
  }

  async function showStack(payload) {
    const target = ensureStackWindow();
    if (target.webContents.isLoading()) {
      await new Promise(resolveReady => target.webContents.once('did-finish-load', resolveReady));
    }
    const wasVisible = target.isVisible();
    const stateKey = JSON.stringify(payload);
    if (stateKey !== lastStackStateKey || !wasVisible) {
      lastStackStateKey = stateKey;
      target.webContents.send('stack:update', payload);
    }
    if (!wasVisible) {
      placeStackWindow();
      target.showInactive();
      if (mac) target.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      if (settings.alwaysOnTop) target.setAlwaysOnTop(true, 'screen-saver', 1);
    }
  }

  async function buildHubPayload() {
    const live = await listLiveConversations({ transcriptCache });
    return {
      ...live,
      language: presentation.language,
      quickApproveEnabled: presentation.quickApproveEnabled
    };
  }

  async function refreshHub({ allowAutoPopup = true } = {}) {
    if (exiting) return null;
    if (hubUpdating) {
      hubUpdateQueued = true;
      return null;
    }
    hubUpdating = true;
    try {
      const payload = await buildHubPayload();
      const newApprovals = payload.pendingApprovals.filter(item => !seenApprovalIds.has(item.id));
      for (const item of newApprovals) seenApprovalIds.add(item.id);
      for (const id of [...seenApprovalIds]) {
        if (!payload.pendingApprovals.some(item => item.id === id)) seenApprovalIds.delete(id);
      }
      if (allowAutoPopup && newApprovals.length > 0 && presentation.quickApproveEnabled) {
        if (presentation.hubPillDisplay !== 'hidden') await showStack(payload);
        else await openHub({ focus: false });
        playSound('bell');
      }
      if (shouldShowStack(payload)) {
        await showStack(payload);
      } else if (stackWindow && !stackWindow.isDestroyed() && stackWindow.isVisible()) {
        stackWindow.hide();
      }
      if (hubWindow && !hubWindow.isDestroyed() && !hubWindow.webContents.isCrashed()) {
        const fullPayload = { ...payload, ...hubFocusState };
        const stateKey = JSON.stringify(fullPayload);
        if (stateKey !== lastHubStateKey) {
          lastHubStateKey = stateKey;
          hubWindow.webContents.send('hub:update', fullPayload);
        }
      }
      return payload;
    } finally {
      hubUpdating = false;
      if (hubUpdateQueued) {
        hubUpdateQueued = false;
        void refreshHub({ allowAutoPopup });
      }
    }
  }

  async function openHub({ focus = true, conversationId, tab } = {}) {
    const target = ensureHubWindow();
    if (target.webContents.isLoading()) {
      await new Promise(resolveReady => target.webContents.once('did-finish-load', resolveReady));
    }
    stackRevealed = false;
    if (stackWindow && !stackWindow.isDestroyed() && stackWindow.isVisible()) stackWindow.hide();
    placeHubWindow();
    const payload = await buildHubPayload();
    hubFocusState = {
      focusRequestId: ++hubFocusSeq,
      ...(conversationId ? { focusConversationId: conversationId } : {}),
      ...(tab ? { focusTab: tab } : {})
    };
    const fullPayload = { ...payload, ...hubFocusState };
    lastHubStateKey = JSON.stringify(fullPayload);
    target.webContents.send('hub:update', fullPayload);
    hubOpenedAt = Date.now();
    if (focus) target.show();
    else target.showInactive();
    if (mac) target.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    if (settings.alwaysOnTop) target.setAlwaysOnTop(true, 'screen-saver', 1);
    update();
  }

  async function toggleHub() {
    if (hubWindow && !hubWindow.isDestroyed() && hubWindow.isVisible()) {
      hubWindow.hide();
      update();
    } else {
      await openHub({ focus: true });
    }
  }

  function syncToy() {
    const request = readJson(desktopToyPath);
    if (!request?.id || request.id === lastToyRequest) return;
    lastToyRequest = request.id;
    if (Date.now() - request.requestedAt >= 10_000 ||
        ![null, 'feather', 'yarn'].includes(request.kind) ||
        (request.kind && !presentation.showPet)) return;
    toy.select(request.kind);
    playback.interrupt();
    source.interact();
  }

  function update({ interactive = false, forceConfig = false } = {}) {
    if (exiting || window.isDestroyed() || page.isCrashed()) return;
    syncConfig(forceConfig);
    syncToy();
    const { showPet, showQuotaRing, showContextRing: showContext, language, sfxEnabled, contextRingMode } = presentation;
    // Desktop playback schedules its own idle actions while the adapter tracks work and quotas.
    const snapshot = source.snapshot(false, quotaSelection, true);
    const now = Date.now();
    clips.expire(now);
    const compressed = trackCompaction(snapshot.context);
    if (snapshot.conversationId !== visibleConversation) {
      pendingFeeding = false;
      visibleConversation = snapshot.conversationId;
      sleepTaps.reset();
      petPokes.reset();
      lastCompletion = undefined;
    }
    if (compaction && compaction.id !== snapshot.context?.conversationId) {
      compaction = undefined;
      compactionUntil = 0;
    }
    if (compressed && window.isVisible() && (showPet || showContext)) {
      compaction = compressed;
      compactionUntil = now + oneShotMs;
      playSound('compaction');
      if (showPet && settings.showBubble) sendQuote({
        text: '-' + contextTokenCount(compressed.savedTokens) + ' ' + t(language, 'CTX') + ' ✦',
        style: 'thought'
      });
    }
    const error = snapshot.state === 'error';
    const canPlay = showPet && window.isVisible() && !drag?.moving;
    const canFeed = canPlay && !settings.lockAction && !playback.selected;
    if (tokenReward(snapshot) && canFeed) pendingFeeding = true;
    if (error) {
      pendingFeeding = false;
      petPokes.reset();
    }
    if (pendingFeeding && canFeed && !clips.active && !snapshot.hookOneShotToken) {
      playback.select('eat_tokens', { oneShot: true });
      pendingFeeding = false;
    }
    const consumed = snapshot.state === 'reset_hype' && snapshot.resetUntil === finishedReset ||
      error && snapshot.errorUntil === finishedError;
    const normalState = consumed ? { ...snapshot, state: 'idle', pose: 'idle' } : snapshot;
    let normal = playback.resolve(normalState, { canIdle: canPlay && !toy.kind, nearEdge });
    if (normal === 'sleeping' && snapshot.work) normal = snapshot.pose;
    const work = snapshot.work || (playback.selected && isWorking(normal) ? normal : null);
    const poke = petPokes.resolve(work, now);
    const toyEligible = !work && !poke && !playback.selected && normal === 'idle' && normalState.state === 'idle';
    const playingToy = toy.playbackToken !== undefined && clips.active?.key === toy.playbackToken;
    const toyAction = playingToy ? clips.active.id : toy.resolve(toyEligible ? 'idle' : 'busy', now);
    let candidate;
    if (canPlay && error && !consumed && (!settings.lockAction || clips.active)) {
      const until = snapshot.errorUntil;
      candidate = { id: 'error', key: 'error:' + until, complete: () => { finishedError = until; } };
    } else if (canPlay && !error) {
      if (poke) {
        candidate = { id: poke.id, key: poke.token, complete: () => petPokes.finish(poke.token) };
      } else if (toyAction) {
        const token = toy.playbackToken;
        candidate = { id: toyAction, key: token, complete: at => toy.finish(token, at) };
      } else if (playback.oneShotToken !== undefined) {
        const token = playback.oneShotToken;
        candidate = { id: normal, key: token, ambientVideo: token === playback.ambientVideoToken, complete: () => {
          if (!playback.finishOneShot(token)) source.finishOneShot(token);
        } };
      } else if (normal === 'reset_hype' && snapshot.resetUntil > now && !playback.selected) {
        const reset = snapshot.resetUntil;
        candidate = { id: normal, key: 'reset:' + reset, complete: () => { finishedReset = reset; } };
      } else if (now < compactionUntil && !playback.selected && normal !== 'sleeping') {
        const celebration = compaction;
        candidate = { id: 'magic', key: celebration, complete: () => {
          if (compaction === celebration) compactionUntil = 0;
        } };
      }
    }
    const clip = clips.resolve(candidate, now, {
      interrupt: candidate?.id === 'error' && clips.active?.key !== candidate.key ||
        drag?.character && drag.moving ||
        poke?.id === 'pout_turn' && ['sweat', 'petting'].includes(clips.active?.id)
    });
    const toyState = toyEligible && !clip ? 'idle' : 'busy';
    const id = dragAction(drag, clip?.id ?? (candidate?.id === normal ? 'idle' : normal));
    const normalAction = actions.get(id) ?? actions.get(source.idleAction) ?? character.actions[0];
    const action = clip?.ambientVideo && normalAction.playbackRate !== undefined
      ? (clip.playbackAction ??= { ...normalAction, playbackRate: 1 }) : normalAction;
    const rows = formatQuotaReport(snapshot.quota);
    const rowsKey = JSON.stringify(rows);
    if (rowsKey !== quotaRowsKey) {
      quotaRowsKey = rowsKey;
      quotaRows = rows;
    }
    const next = { action, side: layoutSide, conversationId: visibleConversation, showBubble: settings.showBubble,
      showPet, showQuotaRing, language, sfxEnabled, patCount, sleepyTapCount, compaction,
      playbackToken: clip?.token,
      quotaFraction: snapshot.primaryPool?.fraction,
      quotaLabel: snapshot.primaryPool?.name ?? quotaEntries.find(entry => entry.id === quotaSelection)?.name, quotaRows,
      showContext, contextRingMode, context: showContext ? snapshot.context : null,
      toy: showPet && !drag && (toyEligible || playingToy && !error) ? toy.kind : null,
      toyBurst: toy.burst };
    if (!current || Object.keys(next).some(key => current[key] !== next[key])) {
      page.send('pet:update', next);
      current = next;
    }
    const completion = completionCue(snapshot.state, snapshot.state === 'reset_hype'
      ? snapshot.resetUntil : snapshot.eventId, !!snapshot.hookOneShotToken);
    if (lastCompletion !== undefined && completion && completion !== lastCompletion) playSound('done');
    lastCompletion = completion;
    if (window.isVisible()) {
      const feeding = id === 'eat_tokens' && next.playbackToken !== undefined;
      const announcement = conversationBubbles(visibleConversation).nextEvent({
        ...snapshot, idleEligible: !drag && !toy.kind && !playback.selected && normal !== 'petting'
      }, now, settings.quietBubbles, {
        enabled: next.showPet && next.showBubble,
        ready: !feeding && !poke?.token && !interactive && now >= quoteReadyAt
      });
      if (announcement) {
        const eventAction = actions.get(announcement.id);
        sendQuote({ text: announcement.text ?? source.pickQuote(announcement.id, announcement.ambient, language),
          style: eventAction?.bubbleStyle });
      }
    }
    if (tray && x11) {
      const key = JSON.stringify([settings, presentation, quotaSelection, playback.selected, toy.kind, window.isVisible()]);
      if (key !== trayMenuKey) {
        tray.setContextMenu(buildMenu());
        trayMenuKey = key;
      }
    }
    return { ...snapshot, work, toyState };
  }

  function sendQuote(quote) {
    if (!presentation.showPet || !quote.text) return;
    const now = Date.now();
    if (!quote.interactive && (!presentation.showBubble || now < quoteReadyAt)) return;
    quoteReadyAt = now + minDisplayMs;
    currentQuote = { ...quote, id: ++quoteId, expiresAt: now + bubbleDurationMs };
    page.send('pet:quote', currentQuote);
  }

  function selectToy(kind) {
    if (kind && !presentation.showPet) return;
    toy.select(kind);
    playback.interrupt();
    source.interact();
    update();
  }

  function selectAction(id) {
    if (actions.get(id)?.oneShot !== true && (id === null || settings.lockAction)) {
      if (!setUnifiedConfig({ autoMode: id === null, pinned: id })) return;
    }
    clips.cancel(Date.now());
    petPokes.reset();
    playback.select(id, { oneShot: actions.get(id)?.oneShot });
    source.interact();
    update({ forceConfig: true });
    const sound = soundForAction(id);
    if (sound) playSound(sound);
  }

  function playSound(scene) {
    if (presentation.sfxEnabled) page.send('pet:chime', scene);
  }

  function changePresentation(key, value) {
    try {
      if (!setUnifiedConfig({ [key]: value })) return;
      const config = readUnifiedConfig();
      if (!desktopMask(config)) writeJson(desktopQuitPath, instance);
      update({ forceConfig: true });
      if (key === 'sfxEnabled' && value) playSound('pet');
    } catch (error) { log('Could not save shared preferences', error); }
  }

  function toggleVisibility() {
    if (window.isVisible()) window.hide();
    else {
      place();
      window.showInactive();
      syncInput();
    }
    update();
  }

  function buildMenu() {
    const prefs = readUnifiedConfig();
    const selected = playback.selected;
    const { language } = prefs;
    const label = key => t(language, key);
    const shared = (key, setting) => ({
      label: label(key), type: 'checkbox', checked: prefs[setting],
      click: item => changePresentation(setting, item.checked)
    });
    return Menu.buildFromTemplate([
      { label: label('Live Conversations & Quick Chat'), click: () => { void openHub({ focus: true }); } },
      { type: 'separator' },
      { label: label(source.followLabel), type: 'checkbox', checked: selected === null,
        click: () => selectAction(null) },
      { label: label('Lock Selected Action'), type: 'checkbox', checked: settings.lockAction,
        click: item => {
          const selectedAction = actions.get(selected);
          const pinned = item.checked ? selectedAction && !selectedAction.oneShot ? selected : source.idleAction : null;
          if (setUnifiedConfig({ autoMode: !item.checked, pinned })) update({ forceConfig: true });
        } },
      ...groups.map(([key, group]) => ({
        label: label(key),
        submenu: character.actions.filter(action => action.group === group).map(action => ({
          label: actionLabel(language, action), type: 'checkbox', checked: selected === action.id,
          click: () => selectAction(action.id)
        }))
      })),
      { type: 'separator' },
      { label: label('Feed Tokens'), enabled: prefs.showPet, click: () => {
        if (update({ interactive: true })?.state === 'error') return;
        selectAction('eat_tokens');
        if (current?.action.id === 'eat_tokens' && settings.showBubble) {
          sendQuote({ text: source.pickQuote('eat_tokens', false, language), style: 'love', interactive: true });
        }
      } },
      shared('Show Pet', 'showPet'),
      shared('Show Quota Ring', 'showQuotaRing'),
      shared('Show Context Ring', 'showContextRing'),
      { label: label('Show Quick Chat Pill'), submenu: [['Always Show', 'always'], ['Click to Show', 'click'], ['Hide', 'hidden']].map(([key, mode]) => ({
        label: label(key), type: 'radio', checked: prefs.hubPillDisplay === mode,
        click: () => changePresentation('hubPillDisplay', mode)
      })) },
      shared('Quick Approve Tools', 'quickApproveEnabled'),
      { label: label('Quota Ring'), submenu: quotaEntries.map(({ id, name }) => ({
        label: quotaName(language, name), type: 'radio', checked: prefs.quotaSelection === id,
        click: () => changePresentation('quotaSelection', id)
      })) },
      { label: label('Context Ring Readout'), submenu: [['Percentage', 'percent'], ['Tokens', 'tokens']].map(([key, mode]) => ({
        label: label(key), type: 'radio', checked: prefs.contextRingMode === mode,
        click: () => changePresentation('contextRingMode', mode)
      })) },
      shared('Always on Top', 'alwaysOnTop'),
      shared('Quiet Bubbles', 'quietBubbles'),
      { label: label('Play Toy'), enabled: prefs.showPet, submenu: [
        { label: label('Feather Wand'), type: 'radio', checked: toy.kind === 'feather', click: () => selectToy('feather') },
        { label: label('Yarn Ball'), type: 'radio', checked: toy.kind === 'yarn', click: () => selectToy('yarn') },
        { type: 'separator' },
        { label: label('Put Away'), enabled: Boolean(toy.kind), click: () => selectToy(null) }
      ] },
      shared('Automatic Bubbles', 'showBubble'),
      shared('Sound Effects', 'sfxEnabled'),
      { label: label('Language'), submenu: Object.entries(languages).map(([id, name]) => ({
        label: name, type: 'radio', checked: id === language, click: () => changePresentation('language', id)
      })) },
      { label: label('Layout Side'), submenu: sides.map(([key, side]) => ({
        label: label(key), type: 'radio', checked: prefs.side === side,
        click: () => changePresentation('side', side)
      })) },
      { label: label('Size'), submenu: desktopScales.map((scale, index) => ({
        label: label(sizeLabels[index]), type: 'radio', checked: prefs.scale === scale,
        click: () => changePresentation('scale', scale)
      })) },
      { label: label(window.isVisible() ? 'Hide Desktop Window' : 'Show Desktop Window'),
        accelerator: visibilityShortcut, click: toggleVisibility },
      { type: 'separator' },
      { label: label('Quit'), click: () => app.quit() }
    ]);
  }

  function moveDrag() {
    if (!drag) return;
    const cursor = screen.getCursorScreenPoint();
    const dx = cursor.x - drag.cursor.x;
    const dy = cursor.y - drag.cursor.y;
    const started = !drag.moving && Math.hypot(dx, dy) >= 5;
    drag.moving ||= started;
    if (drag.moving) {
      const changedSide = place({
        x: drag.position.x + dx, y: drag.position.y + dy
      }, screen.getDisplayNearestPoint(cursor), drag.side, drag.scale);
      if (started || changedSide) update({ interactive: true });
    }
  }

  function endDrag() {
    const finished = drag;
    drag = null;
    const moved = finished?.moving;
    if (moved) {
      if (dragInteracts(finished)) {
        if (finished.before === 'sleeping' && playback.selected === 'sleeping') selectAction(null);
        else source.interact();
      }
      save();
    }
    syncInput();
    if (moved) update({ interactive: true });
    return Boolean(moved);
  }

  function listen(channel, callback) {
    ipcMain.on(channel, (event, ...args) => { if (event.sender === page) callback(...args); });
  }
  function handle(channel, callback) {
    ipcMain.handle(channel, event => event.sender === page ? callback() : undefined);
  }

  handle('pet:init', () => {
    update();
    return { ...current, name: character.name, actions: character.actions, sidebarWidth,
      quote: currentQuote?.expiresAt > Date.now() ? currentQuote : undefined };
  });
  listen('pet:headpat', () => {
    const snapshot = update({ interactive: true });
    if (!snapshot || !presentation.showPet) return;
    if (current?.action.id === 'sleeping' && !sleepTaps.tap(Date.now())) {
      sleepyTapCount++;
      update({ interactive: true });
      sendQuote({ text: source.pickQuote('sleeping', false, presentation.language), style: 'thought', interactive: true, dream: true });
      return;
    }
    source.interact();
    const language = presentation.language;
    const reaction = petPokes.react(snapshot.work, Date.now(), language);
    if (!reaction) return;
    if (reaction.id !== 'petting') {
      const text = reaction.reason ? (character.quoteBooks[language] ?? character.quoteBooks.en).pout[reaction.reason]
        : reaction.text;
      update({ interactive: true });
      if (text) sendQuote({ text, style: 'burst', interactive: true });
      playSound('poke');
      return;
    }
    playback.headpat();
    patCount++;
    update({ interactive: true });
    sendQuote({ text: source.pickQuote(source.petAction, false, presentation.language),
      style: 'love', interactive: true });
    playSound('pet');
  });
  listen('pet:one-shot-ended', token => {
    if (clips.finish(token, Date.now())) update();
  });
  listen('pet:toy-near', manual => {
    const snapshot = update({ interactive: true });
    if (!snapshot || !window.isVisible() || drag || !presentation.showPet) return;
    const reaction = toy.approach(snapshot.toyState, Date.now(), manual === true, presentation.language);
    if (!reaction) return;
    update({ interactive: true });
    if (toy.kind === 'feather') playSound('bell');
    if (reaction.text) {
      sendQuote({ text: reaction.text, style: 'love', interactive: manual === true });
      if (toy.kind === 'yarn') playSound('pet');
    }
  });
  listen('pet:toy-away', () => selectToy(null));
  listen('pet:report-quota', () => {
    if (!presentation.showQuotaRing) return;
    try { source.refreshQuotas(); }
    catch (error) { log('Could not request quota refresh', error); }
  });
  listen('pet:menu', () => {
    buildMenu().popup({ window });
  });
  listen('pet:toggle-click-overlays', () => {
    if (hubWindow && !hubWindow.isDestroyed() && hubWindow.isVisible()) {
      hubWindow.hide();
      update();
      return;
    }
    if (presentation.hubPillDisplay === 'hidden') return;
    stackRevealed = !stackRevealed;
    void refreshHub({ allowAutoPopup: false });
  });
  listen('pet:hub-toggle', () => { void toggleHub(); });
  listen('pet:hub-open', () => { void openHub({ focus: true }); });
  ipcMain.handle('stack:init', async event => {
    if (!stackWindow || stackWindow.isDestroyed() || event.sender !== stackWindow.webContents) return undefined;
    return buildHubPayload();
  });
  ipcMain.on('stack:resize', (event, height) => {
    if (!stackWindow || stackWindow.isDestroyed() || event.sender !== stackWindow.webContents) return;
    const clamped = Math.min(340, Math.max(56, Math.round(Number(height) || 112)));
    if (clamped !== stackSize.height) {
      stackSize.height = clamped;
      placeStackWindow();
    }
  });
  ipcMain.on('stack:collapse', event => {
    if (!stackWindow || stackWindow.isDestroyed() || event.sender !== stackWindow.webContents) return;
    stackRevealed = false;
    stackWindow.hide();
  });
  ipcMain.on('stack:open-conversation', (event, payload) => {
    if (!stackWindow || stackWindow.isDestroyed() || event.sender !== stackWindow.webContents) return;
    void openHub({ focus: true, conversationId: payload?.conversationId, tab: payload?.tab });
  });
  ipcMain.handle('stack:decide-approval', async (event, payload) => {
    if (!stackWindow || stackWindow.isDestroyed() || event.sender !== stackWindow.webContents) return { ok: false };
    const ok = writeApprovalDecision(payload?.id, payload?.decision, payload?.reason);
    await refreshHub({ allowAutoPopup: false });
    update();
    return { ok };
  });
  ipcMain.handle('hub:init', async event => {
    if (!hubWindow || hubWindow.isDestroyed() || event.sender !== hubWindow.webContents) return undefined;
    return { ...(await buildHubPayload()), ...hubFocusState };
  });
  ipcMain.handle('hub:refresh', async event => {
    if (!hubWindow || hubWindow.isDestroyed() || event.sender !== hubWindow.webContents) return undefined;
    return refreshHub({ allowAutoPopup: false });
  });
  ipcMain.on('hub:close', event => {
    if (hubWindow && !hubWindow.isDestroyed() && event.sender === hubWindow.webContents) {
      hubWindow.hide();
      update();
    }
  });
  ipcMain.on('hub:focus', event => {
    if (hubWindow && !hubWindow.isDestroyed() && event.sender === hubWindow.webContents) {
      hubWindow.focus();
    }
  });
  ipcMain.handle('hub:reply', async (event, payload) => {
    if (!hubWindow || hubWindow.isDestroyed() || event.sender !== hubWindow.webContents) return { ok: false };
    const result = await sendQuickReply({
      conversationId: payload?.conversationId,
      prompt: payload?.prompt,
      cwd: payload?.cwd
    });
    void refreshHub({ allowAutoPopup: false });
    return result;
  });
  ipcMain.handle('hub:new-chat', async (event, payload) => {
    if (!hubWindow || hubWindow.isDestroyed() || event.sender !== hubWindow.webContents) return { ok: false };
    const result = await startQuickChat({
      prompt: payload?.prompt,
      cwd: payload?.cwd,
      projectId: payload?.projectId
    });
    void refreshHub({ allowAutoPopup: false });
    return result;
  });
  ipcMain.handle('hub:decide-approval', async (event, payload) => {
    if (!hubWindow || hubWindow.isDestroyed() || event.sender !== hubWindow.webContents) return { ok: false };
    const ok = writeApprovalDecision(payload?.id, payload?.decision, payload?.reason);
    await refreshHub({ allowAutoPopup: false });
    update();
    return { ok };
  });
  listen('pet:hit-regions', regions => {
    if (!Array.isArray(regions) || regions.length > 6 || !regions.every(rect =>
      rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) &&
      rect.width > 0 && rect.height > 0 &&
      (rect.circle === undefined || rect.circle === true) &&
      (rect.cornerRadius === undefined || (Number.isFinite(rect.cornerRadius) && rect.cornerRadius >= 0)))) return;
    rects = regions;
    syncInput();
  });
  listen('pet:drag-start', character => {
    const [x, y] = window.getPosition();
    drag = { cursor: screen.getCursorScreenPoint(), position: { x, y }, moving: false,
      side: layoutSide, scale: windowScale, character: character === true, before: current?.action.id };
    setMouseIgnored(false);
  });
  listen('pet:drag-move', moveDrag);
  listen('pet:drag-cancel', endDrag);
  handle('pet:drag-end', () => {
    moveDrag();
    return endDrag();
  });

  const restore = () => {
    if (!window.isVisible()) toggleVisibility();
    else window.showInactive();
  };
  app.on('activate', restore);
  app.on('second-instance', restore);
  const inputTimer = setInterval(pollInput, 15);
  const stopWatchdog = watchDesktopParent(process.env.GEMINI_CHAN_HOST_PID, () => app.quit());
  app.on('before-quit', () => {
    exiting = true;
    globalShortcut.unregisterAll();
    clearInterval(updateTimer);
    clearInterval(inputTimer);
    clearInterval(hubPollTimer);
    stopWatchdog?.();
    if (hubWindow && !hubWindow.isDestroyed()) hubWindow.destroy();
    if (stackWindow && !stackWindow.isDestroyed()) stackWindow.destroy();
    save();
  });
  window.on('close', event => {
    if (exiting) return;
    event.preventDefault();
    if (window.isVisible()) toggleVisibility();
  });
  window.on('closed', () => {
    clearInterval(updateTimer);
    clearInterval(inputTimer);
  });
  window.on('show', () => syncInput());
  window.on('hide', () => {
    endDrag();
    setMouseIgnored(true);
    if (stackWindow && !stackWindow.isDestroyed() && stackWindow.isVisible()) stackWindow.hide();
  });

  for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) {
    screen.on(event, () => { place(); save(); });
  }
  const image = nativeImage.createFromPath(character.logoPath);
  const traySize = mac ? 18 : 22;
  const trayIcon = image.resize({ width: traySize, height: traySize });
  if (mac) {
    trayIcon.addRepresentation({
      scaleFactor: 2, buffer: image.resize({ width: traySize * 2, height: traySize * 2 }).toPNG()
    });
  }
  tray = new Tray(trayIcon);
  tray.setToolTip(character.name);
  if (x11) {
    tray.on('click', () => buildMenu().popup({ window }));
  } else {
    const popup = () => {
      const menu = buildMenu();
      if (process.platform === 'win32') tray.popUpContextMenu(menu, screen.getCursorScreenPoint());
      else tray.popUpContextMenu(menu);
    };
    tray.on('click', popup);
    tray.on('right-click', popup);
  }

  await window.loadFile(localFile('./index.html'));
  place();
  log('Desktop pet started', { platform: process.platform, scale: windowScale, position });
  window.showInactive();
  syncInput();
  configMonitor = watchUnifiedConfig(() => update());
  update();
  updateTimer = setInterval(update, 300);
  const toyWatcher = watchFile(desktopToyPath, { interval: 100, persistent: false }, () => update());
  const approvalWatcher = watchFile(pendingApprovalsPath, { interval: 150, persistent: false }, () => {
    void refreshHub({ allowAutoPopup: true });
  });
  const hookWatcher = watchFile(hookStatePath, { interval: 300, persistent: false }, () => {
    void refreshHub({ allowAutoPopup: false });
  });
  void refreshHub({ allowAutoPopup: true });
  hubPollTimer = setInterval(() => {
    void refreshHub({ allowAutoPopup: true });
  }, 1500);
  app.once('before-quit', () => {
    configMonitor.close();
    toyWatcher.stop();
    approvalWatcher.stop();
    hookWatcher.stop();
  });

  try {
    if (!globalShortcut.register(visibilityShortcut, toggleVisibility)) {
      console.warn('Desktop pet shortcut unavailable:', visibilityShortcut);
      log('Desktop pet shortcut unavailable', visibilityShortcut);
    }
  } catch (error) {
    console.warn('Could not register desktop pet shortcut:', error);
    log('Could not register desktop pet shortcut', error);
  }

  try {
    writeJson(desktopPidPath, instance);
    const quitTimer = setInterval(() => {
      if (sameDesktopInstance(readJson(desktopQuitPath), instance)) app.quit();
    }, 200).unref();
    const cleanup = () => {
      clearInterval(quitTimer);
      clearDesktopRecord(desktopPidPath, instance);
      clearDesktopRecord(desktopQuitPath, instance);
    };
    process.once('exit', cleanup);
  } catch (error) {
    log('Could not publish desktop pet status', error);
  }
}
