export const sidebarWidth = 250;
export const baseSize = { width: 640, height: 320 };
const stageWidth = 380;
export const ringRadius = 26;
// Stable resting silhouette measured from the bundled idle WebM in the 380px stage.
const petEdges = [114, 270];

export function desktopWindowSize(preferredScale, workArea) {
  const scale = Math.min(preferredScale, workArea.width / baseSize.width, workArea.height / baseSize.height);
  return {
    scale, width: Math.round(baseSize.width * scale), height: Math.round(baseSize.height * scale)
  };
}

export function positionForSideChange(position, side, scale) {
  const offset = Math.round(sidebarWidth * scale);
  return { ...position, x: position.x + (side === 'right' ? offset : -offset) };
}

// Alpha > 20 bounds projected into the 380 × 296 stage. The fallback PNGs
// and the bottom-aligned WebMs use different framing. Keep the gaps beside
// the ears, skirt and boots open in both formats.
const pngSilhouette = [
  [138, 22, 240, 48], [121, 48, 281, 72], [104, 72, 301, 132],
  [94, 132, 286, 206], [104, 206, 281, 228], [155, 228, 271, 252], [168, 252, 253, 265]
];
const videoSilhouette = [
  [179, 78, 197, 85], [169, 85, 203, 92], [246, 80, 256, 89], [236, 86, 249, 94],
  [148, 92, 245, 95], [139, 95, 244, 103], [128, 103, 246, 157],
  [116, 157, 263, 228], [133, 228, 258, 240], [146, 240, 258, 252],
  [164, 252, 256, 266], [170, 266, 247, 276]
];

export function characterHitRegions({ x, y, width, height }, hasVideo = false) {
  const sx = width / stageWidth;
  const sy = height / 296;
  const silhouette = hasVideo ? videoSilhouette : pngSilhouette;
  return silhouette.map(([left, top, right, bottom]) => ({
    x: x + left * sx, y: y + top * sy, width: (right - left) * sx, height: (bottom - top) * sy
  }));
}

// Matches the centered stage, bubble column and meters.
function desktopFootprint(side, { showPet, showQuotaRing, showContextRing, edgeInset = 0, contourEdges = false }) {
  const inset = Number.isInteger(edgeInset) && edgeInset > 0 ? edgeInset : 0;
  const stageLeft = (baseSize.width - stageWidth + sidebarWidth) / 2;
  const petLeft = stageLeft + (contourEdges ? petEdges[0] : 0);
  const petRight = stageLeft + (contourEdges ? petEdges[1] : stageWidth);
  const ringCount = Number(showQuotaRing) + Number(showContextRing);
  const ringRight = stageLeft - 4 + (showPet ? 0 : 52);
  const ringLeft = ringRight - ringCount * 52 - (ringCount === 2 ? 8 : 0);
  const left = (ringCount ? ringLeft : petLeft) - inset;
  const right = (showPet ? petRight : ringRight) + inset;
  const anchor = showPet ? stageLeft + stageWidth / 2 : (ringLeft + ringRight) / 2;
  const top = showPet ? 24 : baseSize.height - 80;
  const bottom = baseSize.height - (showPet ? 10 : 28);
  if (side === 'left') return { left, right, anchor, top, bottom };
  const contourOffset = contourEdges && showPet ? petEdges[0] + petEdges[1] - stageWidth : 0;
  return { left: baseSize.width - right + contourOffset,
    right: baseSize.width - left + (ringCount ? 0 : contourOffset),
    anchor: baseSize.width - anchor, top, bottom };
}

export function desktopAnchorPoint(position, side, scale, config) {
  const { anchor, top, bottom } = desktopFootprint(side, config);
  return { x: Math.round(position.x + anchor * scale), y: Math.round(position.y + (top + bottom) * scale / 2) };
}

export function petNearHorizontalEdge(position, side, scale, config, workArea) {
  if (!config.showPet) return false;
  const { x } = desktopAnchorPoint(position, side, scale, config);
  const footprint = desktopFootprint(side, { ...config, edgeInset: 0 });
  return x + (footprint.left - footprint.anchor) * scale - workArea.x <= 48;
}

export function placeDesktopWindow(target, workArea, config, fromSide = config.side, fromScale) {
  const { scale, width, height } = desktopWindowSize(config.scale, workArea);
  const rightEdge = workArea.x + workArea.width;
  const bottomEdge = workArea.y + workArea.height;
  const distanceToEdge = 48;
  const original = desktopFootprint(fromSide, config);
  const anchor = target ? target.x + original.anchor * (fromScale ?? scale)
    : rightEdge - width - 18 + original.anchor * scale;
  const petHalfWidth = (config.showPet && !config.contourEdges ? stageWidth : original.right - original.left) * scale / 2;
  const nearLeft = anchor - petHalfWidth - workArea.x < distanceToEdge;
  const nearRight = rightEdge - anchor - petHalfWidth < distanceToEdge;
  const side = config.lockSide ? fromSide
    : nearLeft && nearRight ? (anchor < workArea.x + workArea.width / 2 ? 'right' : 'left')
      : nearLeft ? 'right' : nearRight ? 'left' : config.side;
  const footprint = desktopFootprint(side, config);
  const { left, right, top, bottom } = footprint;
  const x = Math.min(Math.max(Math.round(anchor - footprint.anchor * scale), Math.ceil(workArea.x - left * scale)),
    Math.floor(rightEdge - right * scale));
  const y = Math.min(Math.max(target?.y ?? bottomEdge - height - 18, Math.ceil(workArea.y - top * scale)),
    Math.floor(bottomEdge - bottom * scale));
  return { x, y, width, height, scale, side };
}

export function visibleDesktopElements(config, ringsRevealed, overlayHidden = false) {
  const showRing = (enabled, mode) => !overlayHidden && enabled && mode !== 'hidden' &&
    (mode !== 'click' || !config.showPet || ringsRevealed);
  return {
    character: !overlayHidden && config.showPet,
    quota: showRing(config.showQuotaRing, config.quotaRingDisplay),
    context: showRing(config.showContextRing, config.contextRingDisplay)
  };
}

export function dockedRingPoint(kind, characterBounds, side, scale, config) {
  const quota = kind === 'quota';
  const otherEnabled = quota ? config.showContextRing : config.showQuotaRing;
  const center = 291 - (!quota && otherEnabled ? 60 : 0) - (config.showPet ? 0 : 14);
  return {
    x: Math.round(characterBounds.x + (side === 'left' ? center : baseSize.width - center) * scale),
    y: Math.round(characterBounds.y + 266 * scale)
  };
}

const ringWindowSize = { width: 340, height: 424 };
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function placeRingWindow(target, workArea, preferredScale, edgeInset) {
  const scale = Math.min(preferredScale, workArea.width / ringWindowSize.width, workArea.height / ringWindowSize.height);
  const width = Math.round(ringWindowSize.width * scale);
  const height = Math.round(ringWindowSize.height * scale);
  const pad = Math.ceil((ringRadius + 10) * scale);
  const inset = Math.min(Math.round(edgeInset * scale), Math.floor(workArea.width / 2) - pad);
  const center = {
    x: clamp(target.x, workArea.x + pad + inset, workArea.x + workArea.width - pad - inset),
    y: clamp(target.y, workArea.y + pad, workArea.y + workArea.height - pad)
  };
  const x = clamp(Math.round(center.x - width / 2), workArea.x, workArea.x + workArea.width - width);
  const y = clamp(Math.round(center.y - height / 2), workArea.y, workArea.y + workArea.height - height);
  return {
    bounds: { x, y, width, height }, center, scale,
    ring: { x: (center.x - x) / scale, y: (center.y - y) / scale }
  };
}

// Only separate rings when clamping introduced the collision. The caller
// keeps the requested positions, so reconnecting a display restores them.
export function placeRingPair(quota, context, preferredScale, edgeInset) {
  const place = ({ target, workArea }, point = target) =>
    placeRingWindow(point, workArea, preferredScale, edgeInset);
  const placements = [place(quota), place(context)];
  const [first, second] = placements;
  if (quota.displayId !== context.displayId) return placements;

  const spacing = Math.ceil(ringRadius * (first.scale + second.scale) +
    6 * Math.min(first.scale, second.scale));
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  if (distance(first.center, second.center) >= spacing) return placements;

  const clamped = [quota, context].map(({ target }, index) => distance(placements[index].center, target) > 0);
  const index = clamped[1] ? 1 : clamped[0] ? 0 : -1;
  if (index < 0) return placements;
  const anchor = placements[1 - index].center;
  const original = placements[index].center;
  const spec = index === 0 ? quota : context;
  const candidates = [
    { x: anchor.x, y: anchor.y - spacing }, { x: anchor.x, y: anchor.y + spacing },
    { x: anchor.x - spacing, y: anchor.y }, { x: anchor.x + spacing, y: anchor.y }
  ].map(point => place(spec, point))
    .filter(candidate => distance(candidate.center, anchor) >= spacing)
    .sort((left, right) => distance(left.center, original) - distance(right.center, original));
  if (candidates.length) placements[index] = candidates[0];
  return placements;
}

export function ringReportPlacement({ x, y }, radius, viewport, report) {
  const margin = 10;
  const gap = 7;
  const above = Math.max(0, y - radius - gap - margin);
  const below = Math.max(0, viewport.height - y - radius - gap - margin);
  const putAbove = report.height <= above || above >= below;
  const maxHeight = putAbove ? above : below;
  return {
    x: clamp(x - report.width / 2, margin, Math.max(margin, viewport.width - report.width - margin)),
    y: putAbove ? y - radius - gap - Math.min(report.height, maxHeight) : y + radius + gap,
    maxHeight
  };
}
