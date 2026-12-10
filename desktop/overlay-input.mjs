import { hitsInteractiveRegion, windowHitShape } from './hit-test.mjs';

export function createOverlayInput(window, inputShape) {
  let bounds;
  let zoom = 1;
  let density = 1;
  let regions = [];
  let activeDrag = false;
  let lastShape;
  let nativeApplied = false;
  let ignored;

  function syncShape() {
    if (!inputShape?.available || window.isDestroyed()) return false;
    const handle = window.getNativeWindowHandle();
    const xid = handle.length >= 4 ? handle.readUInt32LE(0) : 0;
    const scale = zoom * density;
    if (lastShape?.regions === regions && lastShape.scale === scale &&
        lastShape.activeDrag === activeDrag && lastShape.xid === xid) return true;
    const shape = activeDrag ? null : windowHitShape(regions, scale);
    if (!inputShape.setRectangles(xid, shape)) return false;
    lastShape = { regions, scale, activeDrag, xid };
    nativeApplied = true;
    return true;
  }

  function poll(cursor) {
    if (window.isDestroyed() || syncShape()) return;
    const ignore = !activeDrag && (!cursor || !bounds || !hitsInteractiveRegion(cursor, bounds, zoom, regions));
    if (nativeApplied) {
      // Electron may already consider the window interactive. Toggle once
      // so its X11 input shape replaces the shape from the failed connection.
      if (!ignore) window.setIgnoreMouseEvents(true);
      nativeApplied = false;
      lastShape = undefined;
      ignored = undefined;
    }
    if (ignored === ignore) return;
    window.setIgnoreMouseEvents(ignore);
    ignored = ignore;
  }

  return {
    get nativeShapeActive() { return Boolean(inputShape?.available && lastShape); },
    invalidate() {
      lastShape = undefined;
      ignored = undefined;
    },
    poll,
    place(position, scale, scaleFactor) {
      bounds = position;
      zoom = scale;
      density = scaleFactor;
    },
    setRegions(next) {
      regions = next;
    },
    capture(active) {
      activeDrag = active;
    }
  };
}

// The tray can own the popup without focusing the taskbar-hidden overlay.
export function popupOverlayMenu(menu, window, onClose, platform = process.platform, {
  tray, position, skipTaskbar = false
} = {}) {
  const focusOverlay = platform === 'win32' && !skipTaskbar;
  function close() {
    if (focusOverlay && !window.isDestroyed()) {
      window.setFocusable(false);
      // Windows の setFocusable(false) は内部で setSkipTaskbar(true) も行うため、
      // そのままだとメニューを閉じた時点でタスクバーのアイコンが消える。
      window.setSkipTaskbar(false);
    }
    onClose();
  }
  try {
    if (platform === 'win32' && skipTaskbar && tray) {
      tray.popUpContextMenu(menu, position);
      close();
      return;
    }
    if (focusOverlay) {
      window.setFocusable(true);
      window.focus();
    }
    menu.popup({ window, callback: close });
  } catch (error) {
    close();
    throw error;
  }
}
