import { contextReadouts, contextTokenCount, renderContextBreakdown } from '../scripts/context-display.mjs';
import { bindRingPopover, contextRingReadout } from './ring-popover.mjs';
import { actionPlaybackRate, createVideoSlots } from './action-playback.mjs';
import { createToyRenderer } from './toy-renderer.mjs';
import { measureVisibleHitRegions } from './hit-test.mjs';
import { characterHitRegion } from './layout.mjs';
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
  },
  hideFallback() {
    drawFrame = undefined;
    frameFallback.hidden = true;
  },
  onEnded: api.oneShotEnded
});
const hearts = document.getElementById('hearts');
const bubble = document.getElementById('quote');
const line = bubble.querySelector('.quote-line');
const report = document.getElementById('ring-report');
const reportTitle = document.getElementById('ring-report-title');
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
const toy = document.getElementById('toy');
const motion = matchMedia('(prefers-reduced-motion: reduce)');
const playToy = createToyRenderer(toy, character, motion, api.toyNear);
const images = new Map();
const quotes = createQuoteThrottle(showQuote);
let quoteSeen = 0;
let state;
let ringsRevealed = false;
let reportContent;
let activeQuote;
let deferredQuote;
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
let lastRegions;

const clamp = (value, limit) => Math.max(-limit, Math.min(limit, value));

function measureHitRegions() {
  const regions = measureVisibleHitRegions([quotaRing, contextRing, report,
    ...(!bubble.classList.contains('is-popping') ? [bubble] : []),
    ...(state?.toy === 'yarn' ? [toy] : [])], hitShapes);
  if (!character.hidden) {
    const { x, y, width, height } = character.getBoundingClientRect();
    regions.push(characterHitRegion({ x, y, width, height }));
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
  contextTip.textContent = contextTooltip(state.language, context);
  contextRing.setAttribute('aria-label', contextTip.textContent + ' · ' + label('Toggle context details'));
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
}

function tick(now) {
  animation = requestAnimationFrame(tick);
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
    if (press?.moving) {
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
  frames.style.transform = `translateY(${-lift}px) rotate(${degrees}deg) scale(${1 / scaleY}, ${scaleY})`;
}

function syncAnimation() {
  cancelAnimationFrame(animation);
  video.sync(Boolean(state?.showPet && !document.hidden), !motion.matches);
  lastTick = frameStart = undefined;
  if (state?.showPet && !document.hidden && !motion.matches) {
    animation = requestAnimationFrame(tick);
  } else {
    stretch = stretchVelocity = tilt = tiltVelocity = breathPhase = lift = fallVelocity = 0;
    landing = false;
    frames.style.removeProperty('transform');
    if (motion.matches && drawFrame && !frameOneShot) {
      frameElapsed = 0;
      drawFrame(0);
      currentFrame = 0;
    }
  }
}

function renderReport(kind) {
  const reportWasHidden = report.hidden;
  const wasQuota = report.hasAttribute('data-quota-report');
  report.hidden = !kind;
  report.toggleAttribute('data-quota-report', kind === 'quota');
  report.toggleAttribute('data-context-report', kind === 'context');
  contextHud.hidden = kind !== 'context';
  quotaReportRows.hidden = kind !== 'quota';
  if (kind && reportWasHidden) {
    if (activeQuote?.interactive) deferredQuote = activeQuote;
    quotes.reset();
    hideQuote();
  } else if (!kind && !reportWasHidden && deferredQuote) {
    quotes.offer(deferredQuote);
    deferredQuote = undefined;
  }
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
  if (!report.hidden) {
    if (interactive) deferredQuote = quote;
    return false;
  }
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

function hasClickRing(next = state) {
  return Boolean(next?.showPet && (next.quotaRingDisplay === 'click' || next.contextRingDisplay === 'click'));
}

function ringVisible(mode, showFlag, showPet) {
  if (!showFlag) return false;
  const resolved = mode ?? 'always';
  if (resolved === 'hidden') return false;
  if (resolved === 'click' && showPet) return ringsRevealed;
  return true;
}

function effectiveRingFlags(next = state) {
  if (!next) return { showQuota: false, showContext: false };
  return {
    showQuota: ringVisible(next.quotaRingDisplay, next.showQuotaRing, next.showPet),
    showContext: ringVisible(next.contextRingDisplay, next.showContext, next.showPet)
  };
}

function togglePetRings() {
  if (!hasClickRing(state)) return false;
  ringsRevealed = !ringsRevealed;
  const { showQuota, showContext } = effectiveRingFlags(state);
  renderQuotaRing(showQuota, state.quotaFraction, state.quotaLabel);
  renderContextRing(showContext, state.context, state.contextRingMode);
  if (!ringsRevealed) popover.close();
  else popover.refresh();
  measureHitRegions();
  return true;
}

function render(next) {
  const previous = state;
  state = next;
  const visibilityChanged = previous?.showPet !== next.showPet;
  const languageChanged = previous?.language !== next.language;
  const conversationChanged = previous?.conversationId !== next.conversationId;
  if (!hasClickRing(previous) && hasClickRing(next)) {
    ringsRevealed = false;
  }
  if (visibilityChanged) {
    character.hidden = !next.showPet;
    document.body.toggleAttribute('data-rings-only', !next.showPet);
  }
  if (languageChanged || hasClickRing(previous) !== hasClickRing(next)) {
    document.documentElement.lang = next.language;
    document.title = label('Desktop Pet');
    character.setAttribute('aria-label', label('Pet {name}', { name: 'Gemini-chan' }));
    character.title = label(hasClickRing(next)
      ? 'Click to pet & toggle rings · Drag to move · Right-click for actions'
      : 'Click to pet · Drag to move · Right-click for actions');
    toy.setAttribute('aria-label', label('Play with toy'));
    bubble.title = label('Pop speech bubble');
  }
  if (previous?.side !== next.side) document.body.dataset.side = next.side;
  const actionChanged = previous?.action.id !== next.action.id || previous.playbackToken !== next.playbackToken;
  const patted = previous && previous.patCount !== next.patCount;
  if (next.showPet && (actionChanged || visibilityChanged)) video.load(next.action, next.playbackToken);
  if (visibilityChanged) syncAnimation();
  if (patted && next.showPet) {
    makeHearts();
    kick(-2.7);
  } else if (previous && previous.sleepyTapCount !== next.sleepyTapCount && next.showPet) kick(-1.25);
  else if (previous && actionChanged && !next.action.video) kick(-1.5);
  if (next.action.id !== 'sleeping') {
    if (activeQuote?.dream) hideQuote();
    if (deferredQuote?.dream) deferredQuote = undefined;
  }
  if (conversationChanged) {
    quotes.discardPending();
    deferredQuote = undefined;
  }
  if (languageChanged || visibilityChanged) {
    quotes.reset();
    deferredQuote = undefined;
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
  const { showQuota, showContext } = effectiveRingFlags(next);
  renderQuotaRing(showQuota, next.quotaFraction, next.quotaLabel);
  renderContextRing(showContext, next.context, next.contextRingMode);
  if (previous && next.compaction && (next.compaction.id !== previous.compaction?.id ||
      next.compaction.count !== previous.compaction?.count)) showCompaction(next.compaction);
  popover.refresh();
  measureHitRegions();
}

function bindDrag(element, kind) {
  element.addEventListener('pointerdown', event => {
    if (event.button !== 0 || press) return;
    element.setPointerCapture(event.pointerId);
    press = { element, id: event.pointerId, at: performance.now(), x: event.screenX,
      startX: event.screenX, startY: event.screenY,
      lastMove: event.timeStamp, tilt: 0 };
    api.startDrag(!kind);
  });

  element.addEventListener('pointermove', event => {
    if (press?.element !== element || press.id !== event.pointerId) return;
    const dx = event.screenX - press.x;
    const elapsed = Math.max(8, event.timeStamp - press.lastMove);
    press.tilt = clamp(dx / elapsed * 8, 10);
    press.moving ||= !kind && Math.hypot(event.screenX - press.startX, event.screenY - press.startY) >= 5;
    press.x = event.screenX;
    press.lastMove = event.timeStamp;
    api.moveDrag();
  });

  element.addEventListener('pointerup', async event => {
    if (press?.element !== element || press.id !== event.pointerId) return;
    const short = performance.now() - press.at < 500;
    const alreadyLifted = lift > 0;
    landing = alreadyLifted;
    press = null;
    const moved = await api.finishDrag();
    if (kind) {
      if (!moved && short) popover.toggle(kind);
    } else if (moved && !alreadyLifted && !motion.matches) {
      lift = 31;
      landing = true;
    } else if (!moved && short) {
      togglePetRings();
      api.headpat();
    }
  });

  for (const event of ['pointercancel', 'lostpointercapture']) {
    element.addEventListener(event, ({ pointerId }) => {
      if (press?.element !== element || press.id !== pointerId) return;
      landing = lift > 0;
      press = null;
      api.cancelDrag();
    });
  }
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
  togglePetRings();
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
window.addEventListener('resize', measureHitRegions);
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
}

void init();
