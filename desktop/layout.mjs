export const sidebarWidth = 250;
export const baseSize = { width: 640, height: 320 };
const stageWidth = 380;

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

export function characterHitRegion({ x, y, width, height }) {
  return { x: x + width * .2, y: y + height * .14, width: width * .6, height: height * .86,
    cornerRadius: 48 };
}

// Matches the centered stage, bubble column and meters.
function desktopFootprint(side, { showPet, showQuotaRing, showContextRing, edgeInset = 0 }) {
  const inset = Number.isInteger(edgeInset) && edgeInset > 0 ? edgeInset : 0;
  const stageLeft = (baseSize.width - stageWidth + sidebarWidth) / 2;
  const petLeft = stageLeft + inset;
  const petRight = stageLeft + stageWidth - inset;
  const ringCount = Number(showQuotaRing) + Number(showContextRing);
  const ringRight = stageLeft - 4 + (showPet ? 0 : 52);
  const ringLeft = ringRight - ringCount * 52 - (ringCount === 2 ? 8 : 0);
  const left = ringCount ? ringLeft : petLeft;
  const right = showPet ? petRight : ringRight;
  const anchor = showPet ? (petLeft + petRight) / 2 : (ringLeft + ringRight) / 2;
  const top = showPet ? 24 : baseSize.height - 80;
  const bottom = baseSize.height - (showPet ? 10 : 28);
  if (side === 'left') return { left, right, anchor, top, bottom };
  return { left: baseSize.width - right, right: baseSize.width - left,
    anchor: baseSize.width - anchor, top, bottom };
}

export function desktopAnchorPoint(position, side, scale, config) {
  const { anchor, top, bottom } = desktopFootprint(side, config);
  return { x: Math.round(position.x + anchor * scale), y: Math.round(position.y + (top + bottom) * scale / 2) };
}

export function petNearHorizontalEdge(position, side, scale, config, workArea) {
  if (!config.showPet) return false;
  const { x } = desktopAnchorPoint(position, side, scale, config);
  const halfWidth = stageWidth * scale / 2;
  return x - halfWidth - workArea.x <= 48;
}

export function placeDesktopWindow(target, workArea, config, fromSide = config.side, fromScale) {
  const { scale, width, height } = desktopWindowSize(config.scale, workArea);
  const rightEdge = workArea.x + workArea.width;
  const bottomEdge = workArea.y + workArea.height;
  const distanceToEdge = 48;
  const original = desktopFootprint(fromSide, config);
  const anchor = target ? target.x + original.anchor * (fromScale ?? scale)
    : rightEdge - width - 18 + original.anchor * scale;
  const petHalfWidth = (config.showPet ? stageWidth : original.right - original.left) * scale / 2;
  const nearLeft = anchor - petHalfWidth - workArea.x < distanceToEdge;
  const nearRight = rightEdge - anchor - petHalfWidth < distanceToEdge;
  const side = nearLeft && nearRight ? (anchor < workArea.x + workArea.width / 2 ? 'right' : 'left')
    : nearLeft ? 'right' : nearRight ? 'left' : config.side;
  const footprint = desktopFootprint(side, config);
  const { left, right, top, bottom } = footprint;
  const x = Math.min(Math.max(Math.round(anchor - footprint.anchor * scale), Math.ceil(workArea.x - left * scale)),
    Math.floor(rightEdge - right * scale));
  const y = Math.min(Math.max(target?.y ?? bottomEdge - height - 18, Math.ceil(workArea.y - top * scale)),
    Math.floor(bottomEdge - bottom * scale));
  return { x, y, width, height, scale, side };
}
