import { contextReadouts, contextTokenCount, renderContextBreakdown } from '../scripts/context-display.mjs';
import { bindRingPopover, contextRingReadout } from './ring-popover.mjs';
import { actionPlaybackRate, createVideoSlots } from './action-playback.mjs';
import { createToyRenderer } from './toy-renderer.mjs';
import { measureVisibleHitRegions } from './hit-test.mjs';
import { characterHitRegions, ringRadius, ringReportPlacement } from './layout.mjs';
import { bubbleRemaining, createQuoteThrottle } from './quote-throttle.mjs';
import { contextTooltip, quotaName, t } from '../sidecars/gemini_chan/i18n.mjs';
import { createSoundPlayer } from '../sidecars/gemini_chan/sfx.mjs';
import { formatPercent } from '../sidecars/gemini_chan/quota-format.mjs';

const api = window.pet;
const character = document.getElementById('character');
const frames = document.getElementById('frames');
const frameFallback = document.getElementById('frame-fallback');
const video = createVideoSlots([...frames.querySelectorAll('video')], {
  showFallback(action, token) {
    loadFrames(action, token);
    frameFallback.hidden = false;
    ensureTick();
    queueMicrotask(measureHitRegions);
  },
  hideFallback() {
    drawFrame = undefined;
    frameFallback.hidden = true;
    measureHitRegions();
  },
  onEnded: api.oneShotEnded
});
const hearts = document.getElementById('hearts');
const bubble = document.getElementById('quote');
const line = bubble.querySelector('.quote-line');
const report = document.getElementById('ring-report');
const reportTitle = document.getElementById('ring-report-title');
const closeReport = document.getElementById('ring-report-close');
const quotaReportRows = document.getElementById('quota-report-rows');
const contextHud = document.getElementById('context-hud');
const contextReportValue = document.getElementById('context-report-value');
const contextReportBar = document.getElementById('context-report-bar');
const contextReportBuckets = document.getElementById('context-report-buckets');
const contextReportEfficiency = document.getElementById('context-report-efficiency');
const quotaRing = document.getElementById('quota-ring');
const quotaProgress = quotaRing.querySelector('.quota-progress');
const quotaValue = quotaRing.querySelector('.quota-value');
const quotaLabel = quotaRing.querySelector('.quota-label');
const contextRing = document.getElementById('context-ring');
const contextProgress = contextRing.querySelector('.quota-progress');
const contextValue = contextRing.querySelector('.context-value');
const contextSecondary = contextRing.querySelector('small');
const contextOrigin = contextRing.querySelector('.context-origin');
const contextTip = contextRing.querySelector('.context-tip');
const contextTipSummary = contextTip.querySelector('.context-tip-summary');
const contextTipBar = contextTip.querySelector('.context-bar');
const contextTipBuckets = contextTip.querySelector('.context-buckets');
const contextTipCache = contextTip.querySelector('.context-tip-cache');
let contextTipKey;
const toy = document.getElementById('toy');
const reducedMotionQuery = matchMedia('(prefers-reduced-motion: reduce)');
const motion = {
  get matches() { return !state?.ignoreReducedMotion && reducedMotionQuery.matches; },
  addEventListener: (...args) => reducedMotionQuery.addEventListener(...args),
  removeEventListener: (...args) => reducedMotionQuery.removeEventListener(...args)
};
const playToy = createToyRenderer(toy, character, motion, api.toyNear);
const images = new Map();
const quotes = createQuoteThrottle(showQuote);
let quoteSeen = 0;
let state;
let role;
let ringCenter;
let reportContent;
let activeQuote;
const rings = { quota: quotaRing, context: contextRing };
const hitShapes = new Map([
  [quotaRing, { circle: true }], [contextRing, { circle: true }],
  [report, { cornerRadius: Number.parseFloat(getComputedStyle(report).borderTopLeftRadius) }],
  [bubble, { cornerRadius: Number.parseFloat(getComputedStyle(bubble).borderTopLeftRadius) }]
]);
const popover = bindRingPopover(rings, renderReport, () => true);
const sound = createSoundPlayer(window.AudioContext, () => Boolean(state?.sfxEnabled));
const label = (key, values) => t(state?.language, key, values);
let press;
let fadeTimer;
let lastToyMeasure = 0;
let hideTimer;
let quoteAnimation;
let animation;
let drawFrame;
let frameCount;
let frameMs;
let frameStart;
let frameElapsed = 0;
let frameOneShot;
let frameToken;
let currentFrame;
let lastTick;
let breathPhase = 0;
const gravity = 1650;
let lift = 0;
let fallVelocity = 0;
let landing = false;
let stretch = 0;
let stretchVelocity = 0;
let tilt = 0;
let tiltVelocity = 0;
let lastTransform = '';
let lastRegions;

const clamp = (value, limit) => Math.max(-limit, Math.min(limit, value));

function measureHitRegions() {
  const regions = measureVisibleHitRegions([quotaRing, contextRing, report,
    ...(!bubble.classList.contains('is-popping') ? [bubble] : []),
    ...(state?.toy === 'yarn' ? [toy] : [])], hitShapes);
  if (!character.hidden) {
    const { x, y, width, height } = character.getBoundingClientRect();
    regions.push(...characterHitRegions({ x, y, width, height }, video.hasVideo));
  }
  const key = JSON.stringify(regions);
  if (key !== lastRegions) {
    lastRegions = key;
    api.setHitRegions(regions);
  }
}

function renderQuotaRing(visible, fraction, name) {
  quotaRing.hidden = !visible;
  if (!visible) return;
  const available = Number.isFinite(fraction);
  const percent = available ? formatPercent(fraction) : '—';
  quotaValue.textContent = percent;
  quotaRing.querySelector('small').textContent = label('Quota');
  quotaLabel.textContent = available && name ? quotaName(state.language, name) : label('Quota');
  quotaProgress.toggleAttribute('hidden', !available || fraction === 0);
  quotaProgress.setAttribute('stroke-dasharray', `${(fraction ?? 0) * 100} 100`);
  quotaRing.toggleAttribute('data-low', available && fraction < 0.25);
  const description = `${quotaLabel.textContent} · ${available
    ? label('{percent} remaining', { percent }) : label('Quota unavailable')}`;
  quotaRing.title = description;
  quotaRing.setAttribute('aria-label', description + ' · ' + label('Show model quotas'));
}

function renderContextRing(visible, context, mode) {
  contextRing.hidden = !visible;
  if (!visible) return;
  const { primary, secondary, showOrigin, arc } = contextRingReadout(context, mode, state.language);
  contextValue.textContent = primary;
  contextSecondary.textContent = secondary;
  contextOrigin.toggleAttribute('hidden', !showOrigin);
  contextRing.toggleAttribute('data-has-usage', arc > 0);
  contextProgress.style.strokeDasharray = `${arc} ${100 - arc}`;
  contextRing.dataset.tone = context?.tone ?? 'cool';
  const key = JSON.stringify([state.language, context?.etag ?? context]);
  if (key !== contextTipKey) {
    contextTipKey = key;
    const { usedPct, tokens, percent } = contextReadouts(context);
    const known = usedPct !== null;
    contextTipSummary.textContent = known ? `${tokens} (${percent})` : label('Context: unavailable');
    contextTipCache.textContent = known ? label('Cache {percent}%', { percent: Math.round(context.cacheHitRate ?? 0) }) : '';
    contextTipBar.hidden = contextTipBuckets.hidden = contextTipCache.hidden = !known;
    if (known) renderContextBreakdown(document, contextTipBar, contextTipBuckets, context, label);
    contextRing.setAttribute('aria-label', contextTooltip(state.language, context) + ' · ' + label('Toggle context details'));
  }
}

function loadFrames(action, token) {
  const { frames: urls, frameMs: duration, spriteSheet } = action;
  frameStart = undefined;
  frameElapsed = 0;
  currentFrame = 0;
  frameOneShot = action.oneShot === true;
  frameToken = token;
  if (spriteSheet) {
    const { file, frameWidth, frameHeight, frames: count, columns, fps } = spriteSheet;
    const rows = Math.ceil(count / columns);
    const atlas = document.createElement('span');
    atlas.className = 'atlas';
    atlas.style.width = 'calc(var(--sprite-size) * ' + Math.min(1, frameWidth / frameHeight) + ')';
    atlas.style.height = 'calc(var(--sprite-size) * ' + Math.min(1, frameHeight / frameWidth) + ')';
    atlas.style.backgroundImage = `url("${file}")`;
    atlas.style.backgroundSize = `${columns * 100}% ${rows * 100}%`;
    drawFrame = index => {
      const x = columns > 1 ? (index % columns) / (columns - 1) * 100 : 0;
      const y = rows > 1 ? Math.floor(index / columns) / (rows - 1) * 100 : 0;
      atlas.style.backgroundPosition = `${x}% ${y}%`;
    };
    frameCount = count;
    frameMs = 1000 / fps;
    frameFallback.replaceChildren(atlas);
  } else {
    const sequence = urls.map(url => images.get(url));
    for (const image of sequence) image.classList.remove('current');
    drawFrame = index => {
      sequence[currentFrame].classList.remove('current');
      sequence[index].classList.add('current');
    };
    frameCount = sequence.length;
    frameMs = duration;
    frameFallback.replaceChildren(...sequence);
  }
  frameMs /= actionPlaybackRate(action);
  drawFrame(0);
}

function kick(impulse) {
  if (!motion.matches && !document.hidden) stretchVelocity = clamp(stretchVelocity + impulse, 3);
  ensureTick();
}

// Idle windows do not need a repaint loop. Only sprite playback, the toy, a
// drag, and the spring simulation below actually change pixels each frame.
function needsAnimation() {
  return Boolean(state?.showPet && !document.hidden && !motion.matches && (drawFrame || state.toy || press ||
    landing || Math.abs(lift) > 0.01 || Math.abs(fallVelocity) > 0.01 ||
    Math.abs(stretch) > 0.0005 || Math.abs(stretchVelocity) > 0.0005 ||
    Math.abs(tilt) > 0.0005 || Math.abs(tiltVelocity) > 0.0005));
}

function ensureTick() {
  if (animation === undefined && needsAnimation()) {
    lastTick = undefined;
    animation = requestAnimationFrame(tick);
  }
}

function tick(now) {
  animation = undefined;
  if (drawFrame) {
    frameElapsed += now - (frameStart ?? now);
    frameStart = now;
    const elapsedFrames = Math.floor(frameElapsed / frameMs);
    const nextFrame = frameOneShot ? Math.min(frameCount - 1, elapsedFrames) : elapsedFrames % frameCount;
    if (nextFrame !== currentFrame) {
      drawFrame(nextFrame);
      currentFrame = nextFrame;
    }
    if (frameToken !== undefined && elapsedFrames >= frameCount) {
      api.oneShotEnded(frameToken);
      frameToken = undefined;
    }
  }

  let dt = Math.min((now - (lastTick ?? now)) / 1000, 0.05);
  lastTick = now;
  if (!video.hasVideo) {
    breathPhase = (breathPhase + dt * 2 * Math.PI / (state.action.id === 'sleeping' ? 4.6 : 3)) % (2 * Math.PI);
  }
  const toyTilt = state.toy ? playToy.draw(now, dt) : 0;
  if (state.toy === 'yarn' && now - lastToyMeasure >= 50) {
    lastToyMeasure = now;
    measureHitRegions();
  }
  const targetTilt = press ? press.tilt * Math.exp(-Math.max(0, now - press.lastMove - 45) / 80)
    : toyTilt;

  // Integrate in small steps so the springs stay stable even when a frame is late.
  while (dt > 0) {
    const step = Math.min(dt, 1 / 120);
    if (press?.moving && press.element === character) {
      landing = false;
      fallVelocity = 0;
      lift += (31 - lift) * (1 - Math.exp(-step * 22));
    } else if (landing) {
      fallVelocity += gravity * step;
      lift -= fallVelocity * step;
      if (lift <= 0) {
        lift = 0;
        landing = false;
        kick(-Math.min(3, fallVelocity / 130));
        fallVelocity = 0;
      }
    }
    stretchVelocity += (-640 * stretch - 44 * stretchVelocity) * step;
    stretch += stretchVelocity * step;
    tiltVelocity += (420 * (targetTilt - tilt) - 36 * tiltVelocity) * step;
    tilt += tiltVelocity * step;
    dt -= step;
  }
  const scaleY = 1 + (video.hasVideo ? 0 : 0.013 * Math.sin(breathPhase)) + stretch;
  const degrees = clamp(tilt, 10);
  const transform = `translateY(${-lift}px) rotate(${degrees}deg) scale(${1 / scaleY}, ${scaleY})`;
  if (transform !== lastTransform) {
    lastTransform = transform;
    frames.style.transform = transform;
  }
  if (needsAnimation()) {
    animation = requestAnimationFrame(tick);
  } else {
    lastTick = undefined;
  }
}

function syncAnimation() {
  cancelAnimationFrame(animation);
  animation = undefined;
  video.sync(Boolean(state?.showPet && !document.hidden), !motion.matches);
  lastTick = frameStart = undefined;
  if (state?.showPet && !document.hidden && !motion.matches) {
    ensureTick();
  } else {
    stretch = stretchVelocity = tilt = tiltVelocity = breathPhase = lift = fallVelocity = 0;
    landing = false;
    lastTransform = '';
    frames.style.removeProperty('transform');
    if (motion.matches && drawFrame && !frameOneShot) {
      frameElapsed = 0;
      drawFrame(0);
      currentFrame = 0;
    }
  }
}

function positionReport() {
  if (!ringCenter || report.hidden) return;
  const { x, y, maxHeight } = ringReportPlacement(ringCenter, ringRadius,
    { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight },
    { width: report.offsetWidth, height: report.scrollHeight + (report.offsetHeight - report.clientHeight) });
  report.style.left = x + 'px';
  report.style.top = y + 'px';
  report.style.maxHeight = maxHeight + 'px';
  measureHitRegions();
}

function positionRing(center) {
  if (!center) return;
  ringCenter = center;
  document.body.style.setProperty('--ring-x', center.x + 'px');
  document.body.style.setProperty('--ring-y', center.y + 'px');
  document.body.toggleAttribute('data-tip-below', center.y < 150);
  positionReport();
  measureHitRegions();
}

function renderReport(kind) {
  const reportWasHidden = report.hidden;
  if (kind && reportWasHidden) api.openReport();
  const wasQuota = report.hasAttribute('data-quota-report');
  report.hidden = !kind;
  report.toggleAttribute('data-quota-report', kind === 'quota');
  report.toggleAttribute('data-context-report', kind === 'context');
  contextHud.hidden = kind !== 'context';
  quotaReportRows.hidden = kind !== 'quota';
  if (kind === 'context') {
    const { context, language } = state;
    const key = JSON.stringify([kind, language, context?.etag ?? context]);
    if (key !== reportContent) {
      reportContent = key;
      reportTitle.textContent = [label('Context'), context?.modelLabel && label(context.modelLabel)].filter(Boolean).join(' · ');
      const { tokens, percent, usedPct } = contextReadouts(context);
      contextReportValue.textContent = usedPct === null ? label('Usage unavailable') : `${tokens} (${percent})`;
      renderContextBreakdown(document, contextReportBar, contextReportBuckets, context, label);
      contextReportEfficiency.textContent = usedPct === null ? '—' : [
        label('Cache {percent}%', { percent: Math.round(context.cacheHitRate ?? 0) }),
        label('{tokens} free', { tokens: contextTokenCount(context.freeTokens) })
      ].join(' · ');
    }
  } else if (kind === 'quota') {
    const lines = state.quotaRows?.flatMap(([name, percentage]) => [quotaName(state.language, name), percentage]);
    const key = JSON.stringify([kind, state.language, lines]);
    if (key !== reportContent) {
      reportContent = key;
      reportTitle.textContent = label('Model Quotas');
      const cells = (lines?.length ? lines : [label('Quota unavailable')]).map(value => {
        const cell = document.createElement('span');
        cell.textContent = value;
        return cell;
      });
      quotaReportRows.replaceChildren(...cells);
    }
    if (reportWasHidden || !wasQuota) api.reportQuota();
  }
  positionReport();
  measureHitRegions();
}

function offerQuote(quote) {
  if (!quote || quote.id <= quoteSeen || !state?.showPet || (!state.showBubble && !quote.interactive)) return;
  quoteSeen = quote.id;
  quotes.offer(quote);
}

function hideQuote() {
  activeQuote = undefined;
  clearTimeout(hideTimer);
  clearTimeout(fadeTimer);
  cancelAnimationFrame(quoteAnimation);
  bubble.hidden = true;
  measureHitRegions();
}

function showQuote(quote) {
  const { text, style, interactive, expiresAt } = quote;
  const remaining = bubbleRemaining(expiresAt);
  if (!remaining || !state?.showPet || (!state.showBubble && !interactive) ||
      (quote.dream && state.action.id !== 'sleeping')) return false;
  activeQuote = quote;
  line.textContent = text;
  bubble.dataset.bubbleStyle = style || 'speech';
  bubble.hidden = false;
  bubble.classList.remove('popping', 'fading', 'is-popping');
  measureHitRegions();
  cancelAnimationFrame(quoteAnimation);
  quoteAnimation = requestAnimationFrame(() => {
    // Restart the entrance animation even when a second click lands mid-animation.
    void bubble.offsetWidth;
    bubble.classList.add('popping');
  });
  clearTimeout(hideTimer);
  clearTimeout(fadeTimer);
  fadeTimer = setTimeout(() => bubble.classList.add('fading'), Math.max(0, remaining - 220));
  hideTimer = setTimeout(hideQuote, remaining);
}

function popQuote() {
  if (bubble.hidden || bubble.classList.contains('is-popping')) return;
  activeQuote = undefined;
  clearTimeout(hideTimer);
  clearTimeout(fadeTimer);
  cancelAnimationFrame(quoteAnimation);
  bubble.classList.remove('popping', 'fading');
  bubble.classList.add('is-popping');
  measureHitRegions();
  void sound.play('pop');
  if (motion.matches) hideQuote();
  else hideTimer = setTimeout(hideQuote, 190);
}

function showCompaction({ savedTokens }) {
  const origin = (contextRing.hidden ? character : contextRing).getBoundingClientRect();
  const destination = (character.hidden ? contextRing : character).getBoundingClientRect();
  const x = origin.left + origin.width / 2;
  const y = origin.top + origin.height / 2;
  const layer = document.getElementById('compaction-effects');
  layer.replaceChildren();
  layer.style.left = x + 'px';
  layer.style.top = y + 'px';
  if (!motion.matches) {
    for (let index = 0; index < 7; index++) {
      const spark = document.createElement('span');
      spark.className = 'compaction-spark';
      spark.textContent = index % 3 === 0 ? '✦' : '·';
      spark.style.setProperty('--dx', destination.left + destination.width / 2 - x + 'px');
      spark.style.setProperty('--dy', destination.top + destination.height * .32 - y + 'px');
      spark.style.setProperty('--arc', -22 - index * 7 + 'px');
      spark.style.animationDelay = index * 65 + 'ms';
      layer.append(spark);
      setTimeout(() => spark.remove(), 1100);
    }
  }
  if (character.hidden || !state.showBubble || !report.hidden) {
    const amount = document.createElement('span');
    amount.className = 'compaction-amount';
    amount.textContent = '-' + contextTokenCount(savedTokens) + ' ' + label('CTX') + ' ✦';
    layer.append(amount);
    setTimeout(() => amount.remove(), 1800);
  }
}

function makeHearts(spark = false) {
  for (const [index, drift] of [-42, -3, 31].entries()) {
    const heart = document.createElement('span');
    heart.className = spark ? 'heart spark' : 'heart';
    heart.textContent = spark ? '✦' : '♥';
    heart.style.setProperty('--drift', drift + 'px');
    heart.style.animationDelay = index * 55 + 'ms';
    hearts.append(heart);
    setTimeout(() => heart.remove(), 1000);
  }
}

function render(next) {
  const previous = state;
  state = next;
  const visibilityChanged = previous?.showPet !== next.showPet;
  const motionChanged = Boolean(previous?.ignoreReducedMotion) !== Boolean(next.ignoreReducedMotion);
  document.documentElement.toggleAttribute('data-ignore-reduced-motion', Boolean(next.ignoreReducedMotion));
  const languageChanged = previous?.language !== next.language;
  if (previous?.side !== next.side) document.body.dataset.side = next.side;
  if (languageChanged) {
    document.documentElement.lang = next.language;
    document.title = label(role === 'quota' ? 'Quota Ring' : role === 'context' ? 'Context Ring' : 'Desktop Pet');
    closeReport.title = label('Close');
    closeReport.setAttribute('aria-label', closeReport.title);
  }
  if (role !== 'character') {
    renderQuotaRing(next.showQuotaRing, next.quotaFraction, next.quotaLabel);
    renderContextRing(next.showContext, next.context, next.contextRingMode);
    popover.refresh();
    if (previous && next.compaction && (next.compaction.id !== previous.compaction?.id ||
        next.compaction.count !== previous.compaction?.count) && role === 'context') showCompaction(next.compaction);
    measureHitRegions();
    return;
  }
  const conversationChanged = previous?.conversationId !== next.conversationId;
  if (visibilityChanged) {
    character.hidden = !next.showPet;
  }
  if (languageChanged || previous?.hasClickRings !== next.hasClickRings) {
    character.setAttribute('aria-label', label('Pet {name}', { name: 'Gemini-chan' }));
    character.title = label(next.hasClickRings
      ? 'Click to pet & toggle rings · Drag to move · Right-click for actions'
      : 'Click to pet · Drag to move · Right-click for actions');
    toy.setAttribute('aria-label', label('Play with toy'));
    bubble.title = label('Pop speech bubble');
  }
  const actionChanged = previous?.action.id !== next.action.id || previous.playbackToken !== next.playbackToken;
  const patted = previous && previous.patCount !== next.patCount;
  if (next.showPet && (actionChanged || visibilityChanged)) video.load(next.action, next.playbackToken);
  if (visibilityChanged || motionChanged) syncAnimation();
  if (patted && next.showPet) {
    makeHearts();
    kick(-2.7);
  } else if (previous && previous.sleepyTapCount !== next.sleepyTapCount && next.showPet) kick(-1.25);
  else if (previous && actionChanged && !next.action.video) kick(-1.5);
  if (next.action.id !== 'sleeping') {
    if (activeQuote?.dream) hideQuote();
  }
  if (conversationChanged) {
    quotes.discardPending();
  }
  if (languageChanged || visibilityChanged) {
    quotes.reset();
    hideQuote();
  } else if (previous?.showBubble && !state.showBubble) {
    quotes.discardPending();
    if (!activeQuote?.interactive) hideQuote();
  }
  playToy.render(next.toy);
  if (previous?.toy && !next.toy) {
    hearts.querySelectorAll('.spark').forEach(particle => particle.remove());
  }
  if (previous && previous.toyBurst !== next.toyBurst && next.toy) makeHearts(true);
  if (next.showPet && actionChanged && next.action.id === 'eat_tokens') makeHearts(true);
  if (previous && next.showCompactionOnPet && next.compaction && (next.compaction.id !== previous.compaction?.id ||
      next.compaction.count !== previous.compaction?.count)) showCompaction(next.compaction);
  measureHitRegions();
  ensureTick();
}

// Chromium pointer screen coordinates are already global DIPs, irrespective
// of the BrowserWindow's page zoom or the display's device scale.
const screenPoint = ({ screenX, screenY }) => ({ x: screenX, y: screenY });

function bindDrag(element, kind) {
  element.addEventListener('pointerdown', event => {
    if (event.button !== 0 || press) return;
    element.setPointerCapture(event.pointerId);
    press = { element, kind, id: event.pointerId, at: performance.now(), x: event.screenX,
      startX: event.screenX, startY: event.screenY,
      lastMove: event.timeStamp, tilt: 0 };
    api.startDrag(screenPoint(event));
    ensureTick();
  });
}

document.addEventListener('pointermove', event => {
  if (press?.id !== event.pointerId) return;
  const dx = event.screenX - press.x;
  const elapsed = Math.max(8, event.timeStamp - press.lastMove);
  press.tilt = clamp(dx / elapsed * 8, 10);
  if (!press.moving) {
    const crossedThreshold = sample => Math.hypot(sample.screenX - press.startX, sample.screenY - press.startY) >= 5;
    press.moving = crossedThreshold(event);
    if (!press.moving) {
      const crossed = event.getCoalescedEvents?.().find(crossedThreshold);
      if (crossed) {
        press.moving = true;
        api.moveDrag(screenPoint(crossed));
      }
    }
  }
  press.x = event.screenX;
  press.lastMove = event.timeStamp;
  api.moveDrag(screenPoint(event));
}, true);

document.addEventListener('pointerup', async event => {
  if (press?.id !== event.pointerId) return;
  const { kind, at } = press;
  const short = performance.now() - at < 500;
  const alreadyLifted = lift > 0;
  landing = alreadyLifted;
  press = null;
  const moved = await api.finishDrag(screenPoint(event));
  if (kind) {
    if (!moved && short) popover.toggle(kind);
  } else if (moved && !alreadyLifted && !motion.matches) {
    lift = 31;
    landing = true;
  } else if (!moved && short) api.headpat();
  ensureTick();
}, true);

for (const event of ['pointercancel', 'lostpointercapture']) {
  document.addEventListener(event, ({ pointerId }) => {
    if (press?.id !== pointerId) return;
    landing = lift > 0;
    press = null;
    api.cancelDrag();
    ensureTick();
  }, true);
}

bindDrag(character);
for (const [kind, ring] of Object.entries(rings)) bindDrag(ring, kind);
bubble.addEventListener('click', popQuote);
bubble.addEventListener('keydown', event => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  popQuote();
});

character.addEventListener('click', event => {
  if (event.detail !== 0) return;
  api.headpat();
});
document.addEventListener('contextmenu', event => {
  event.preventDefault();
  api.menu();
});
character.addEventListener('dblclick', () => { if (state?.toy) api.putToyAway(); });
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  popover.close();
  if (state?.toy) api.putToyAway();
});
closeReport.addEventListener('click', () => popover.close());
window.addEventListener('resize', () => { positionReport(); measureHitRegions(); });
document.addEventListener('visibilitychange', () => { syncAnimation(); measureHitRegions(); });
motion.addEventListener('change', syncAnimation);
const resizeObserver = new ResizeObserver(measureHitRegions);
resizeObserver.observe(character);
resizeObserver.observe(bubble);
resizeObserver.observe(report);
resizeObserver.observe(quotaRing);
resizeObserver.observe(contextRing);

async function init() {
  const initial = await api.init();
  role = initial.kind;
  document.body.dataset.role = role;
  positionRing(initial.ring);
  api.onRingLayout(positionRing);
  api.onDismissReport(() => popover.close());
  document.body.style.setProperty('--sidebar-width', initial.sidebarWidth + 'px');
  for (const action of initial.actions) {
    for (const url of action.frames) {
      if (images.has(url)) continue;
      const image = new Image();
      image.alt = '';
      image.draggable = false;
      image.src = url;
      images.set(url, image);
    }
  }
  api.onUpdate(render);
  api.onQuote(offerQuote);
  api.onChime(sound.play);
  api.onCursor(playToy.movePointer);
  api.onMeasure(measureHitRegions);
  render(initial);
  offerQuote(initial.quote);
  api.ready();
}

void init();
