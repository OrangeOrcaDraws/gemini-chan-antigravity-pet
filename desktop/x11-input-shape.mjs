import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';

const shapeSet = 0;
const shapeInput = 2;
const unsorted = 0;
const xShapeRectangles = 1;
const xShapeMask = 2;
const xShapeSelectInput = 6;
const familyLocal = 256;
const familyWild = 65535;
const cookieAuth = 'MIT-MAGIC-COOKIE-1';

export function parseX11Display(display) {
  if (typeof display !== 'string' || !display.trim()) return null;
  const trimmed = display.trim();
  const localSocket = trimmed.match(/^\/tmp\/\.X11-unix\/X(\d+)$/);
  if (localSocket) return { socketPath: trimmed, host: '', displayNumber: localSocket[1] };
  const colon = trimmed.lastIndexOf(':');
  if (colon === -1) return null;
  const host = trimmed.slice(0, colon);
  const rest = trimmed.slice(colon + 1);
  const match = rest.match(/^(\d+)(?:\.(\d+))?$/);
  if (!match) return null;
  const displayNumber = match[1];
  if (!host || host === 'unix') {
    return { socketPath: `/tmp/.X11-unix/X${displayNumber}`, host: '', displayNumber };
  }
  return null;
}

export function parseXauthority(buffer) {
  if (!Buffer.isBuffer(buffer)) return [];
  const entries = [];
  let offset = 0;
  const readBytes = () => {
    if (offset + 2 > buffer.length) return null;
    const length = buffer.readUInt16BE(offset);
    offset += 2;
    if (offset + length > buffer.length) return null;
    const value = buffer.subarray(offset, offset + length);
    offset += length;
    return value;
  };
  while (offset + 2 <= buffer.length) {
    const family = buffer.readUInt16BE(offset);
    offset += 2;
    const address = readBytes();
    const number = readBytes();
    const name = readBytes();
    const data = readBytes();
    if (!address || !number || !name || !data) break;
    entries.push({
      family,
      address: address.toString('utf8'),
      number: number.toString('utf8'),
      name: name.toString('utf8'),
      data
    });
  }
  return entries;
}

export function selectXauthority(entries, target, localHost = hostname()) {
  if (!Array.isArray(entries) || !target) return { name: '', data: Buffer.alloc(0) };
  const matchesNumber = entry => entry.number === '' || entry.number === target.displayNumber;
  const candidates = entries.filter(entry => entry.name === cookieAuth && matchesNumber(entry));
  const chosen = candidates.find(entry => entry.family === familyLocal && entry.address === localHost)
    ?? candidates.find(entry => entry.family === familyWild);
  return chosen ? { name: chosen.name, data: chosen.data } : { name: '', data: Buffer.alloc(0) };
}

function pad4(length) {
  return (4 - (length % 4)) % 4;
}

export function encodeSetupRequest(auth = { name: '', data: Buffer.alloc(0) }) {
  const name = Buffer.from(auth.name ?? '', 'utf8');
  const data = Buffer.isBuffer(auth.data) ? auth.data : Buffer.alloc(0);
  const buffer = Buffer.alloc(12 + name.length + pad4(name.length) + data.length + pad4(data.length));
  buffer[0] = 0x6c; // Little-endian ('l')
  buffer.writeUInt16LE(11, 2);
  buffer.writeUInt16LE(0, 4);
  buffer.writeUInt16LE(name.length, 6);
  buffer.writeUInt16LE(data.length, 8);
  let offset = 12;
  name.copy(buffer, offset);
  offset += name.length + pad4(name.length);
  data.copy(buffer, offset);
  return buffer;
}

export function encodeQueryExtension(extensionName) {
  const name = Buffer.from(extensionName, 'ascii');
  const length = 8 + name.length + pad4(name.length);
  const buffer = Buffer.alloc(length);
  buffer[0] = 98; // QueryExtension
  buffer.writeUInt16LE(length / 4, 2);
  buffer.writeUInt16LE(name.length, 4);
  name.copy(buffer, 8);
  return buffer;
}

export function encodeShapeInputRectangles(shapeOpcode, xid, rects) {
  const valid = rects.filter(rect =>
    Number.isFinite(rect?.x) && Number.isFinite(rect?.y) &&
    Number.isFinite(rect?.width) && Number.isFinite(rect?.height) &&
    rect.width > 0 && rect.height > 0);
  const words = 4 + valid.length * 2;
  const buffer = Buffer.alloc(words * 4);
  buffer[0] = shapeOpcode;
  buffer[1] = xShapeRectangles;
  buffer.writeUInt16LE(words, 2);
  buffer[4] = shapeSet;
  buffer[5] = shapeInput;
  buffer[6] = unsorted;
  buffer.writeUInt32LE(xid >>> 0, 8);
  buffer.writeInt16LE(0, 12);
  buffer.writeInt16LE(0, 14);
  let offset = 16;
  for (const rect of valid) {
    buffer.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(rect.x))), offset);
    buffer.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(rect.y))), offset + 2);
    buffer.writeUInt16LE(Math.max(1, Math.min(65535, Math.round(rect.width))), offset + 4);
    buffer.writeUInt16LE(Math.max(1, Math.min(65535, Math.round(rect.height))), offset + 6);
    offset += 8;
  }
  return buffer;
}

export function encodeResetInputShape(shapeOpcode, xid) {
  const buffer = Buffer.alloc(20);
  buffer[0] = shapeOpcode;
  buffer[1] = xShapeMask;
  buffer.writeUInt16LE(5, 2);
  buffer[4] = shapeSet;
  buffer[5] = shapeInput;
  buffer.writeUInt32LE(xid >>> 0, 8);
  buffer.writeInt16LE(0, 12);
  buffer.writeInt16LE(0, 14);
  buffer.writeUInt32LE(0, 16); // None: restore default full-window input region
  return buffer;
}

export function encodeSelectShapeInput(shapeOpcode, xid, enable = true) {
  const buffer = Buffer.alloc(12);
  buffer[0] = shapeOpcode;
  buffer[1] = xShapeSelectInput;
  buffer.writeUInt16LE(3, 2);
  buffer.writeUInt32LE(xid >>> 0, 4);
  buffer[8] = enable ? 1 : 0;
  return buffer;
}

function readAuth(target, env, home, localHost) {
  const authPath = env.XAUTHORITY || join(home, '.Xauthority');
  try {
    return selectXauthority(parseXauthority(readFileSync(authPath)), target, localHost);
  } catch {
    return { name: '', data: Buffer.alloc(0) };
  }
}

export function connectX11InputShape({
  env = process.env,
  home = homedir(),
  localHost = hostname(),
  connect = createConnection,
  timeoutMs = 2000,
  restoreDelayMs = 48
} = {}) {
  const target = parseX11Display(env.DISPLAY);
  if (!target) return Promise.resolve(null);
  const auth = readAuth(target, env, home, localHost);

  return new Promise(resolve => {
    let settled = false;
    let closed = false;
    let phase = 'setup-header';
    let needed = 8;
    let maxRequestWords = 65535;
    let shapeEventBase = 0;
    let paused = false;
    const selectedWindows = new Set();
    const desiredPackets = new Map();
    const dirtyWindows = new Set();
    const restoreTimers = new Map();
    let chunks = [];
    let buffered = 0;

    const clearRestoreTimer = id => {
      const timer = restoreTimers.get(id);
      if (timer) {
        clearTimeout(timer);
        restoreTimers.delete(id);
      }
    };

    const scheduleRestore = id => {
      if (closed || !desiredPackets.get(id)) {
        dirtyWindows.delete(id);
        clearRestoreTimer(id);
        return;
      }
      if (paused) {
        dirtyWindows.add(id);
        clearRestoreTimer(id);
        return;
      }
      clearRestoreTimer(id);
      if (!(restoreDelayMs > 0)) {
        dirtyWindows.delete(id);
        const desired = desiredPackets.get(id);
        if (!closed && desired) socket.write(desired);
        return;
      }
      const timer = setTimeout(() => {
        restoreTimers.delete(id);
        dirtyWindows.delete(id);
        const desired = desiredPackets.get(id);
        if (!closed && !paused && desired) socket.write(desired);
      }, restoreDelayMs);
      timer.unref?.();
      restoreTimers.set(id, timer);
    };

    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    let socket;
    try { socket = connect({ path: target.socketPath }); }
    catch { resolve(null); return; }

    const cleanUp = () => {
      if (closed) return;
      closed = true;
      for (const timer of restoreTimers.values()) clearTimeout(timer);
      restoreTimers.clear();
      dirtyWindows.clear();
      desiredPackets.clear();
      selectedWindows.clear();
      chunks = [];
      buffered = 0;
      finish(null);
    };

    const fail = () => {
      if (closed) return;
      cleanUp();
      try { socket.destroy(); } catch {}
    };

    const timer = setTimeout(fail, timeoutMs);
    timer.unref?.();

    function take(count) {
      const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, buffered);
      const out = combined.subarray(0, count);
      const rest = combined.subarray(count);
      chunks = rest.length ? [rest] : [];
      buffered = rest.length;
      return out;
    }

    socket.on('error', fail);
    socket.on('close', cleanUp);
    socket.on('connect', () => {
      if (!closed) socket.write(encodeSetupRequest(auth));
    });
    socket.on('data', chunk => {
      if (closed) return;
      chunks.push(chunk);
      buffered += chunk.length;
      while (buffered >= needed && !closed) {
        if (phase === 'setup-header') {
          const header = take(8);
          if (header[0] !== 1) return fail();
          needed = header.readUInt16LE(6) * 4;
          phase = 'setup-body';
        } else if (phase === 'setup-body') {
          const body = take(needed);
          if (body.length >= 20) maxRequestWords = body.readUInt16LE(18) || maxRequestWords;
          phase = 'query-shape';
          needed = 32;
          socket.write(encodeQueryExtension('SHAPE'));
        } else if (phase === 'query-shape') {
          const reply = take(32);
          if (reply[0] !== 1 || reply[8] !== 1 || reply.readUInt32LE(4) !== 0) return fail();
          const shapeOpcode = reply[9];
          shapeEventBase = reply[10] >= 64 && reply[10] < 128 ? reply[10] : 0;
          phase = 'shape-requests';
          socket.unref?.();
          const maxRects = Math.max(1, Math.floor((maxRequestWords - 4) / 2));
          finish({
            maxRects,
            get available() { return !closed; },
            setRectangles(xid, rects) {
              if (closed || !Number.isInteger(xid) || xid <= 0) return false;
              const id = xid >>> 0;
              clearRestoreTimer(id);
              dirtyWindows.delete(id);
              let packet;
              if (rects === null) {
                desiredPackets.delete(id);
                packet = encodeResetInputShape(shapeOpcode, id);
              } else {
                packet = encodeShapeInputRectangles(shapeOpcode, id, rects.slice(0, maxRects));
                desiredPackets.set(id, packet);
              }
              if (shapeEventBase && !selectedWindows.has(id)) {
                selectedWindows.add(id);
                socket.write(encodeSelectShapeInput(shapeOpcode, id, true));
              }
              socket.write(packet);
              return true;
            },
            forgetWindow(xid) {
              const id = xid >>> 0;
              clearRestoreTimer(id);
              dirtyWindows.delete(id);
              desiredPackets.delete(id);
              selectedWindows.delete(id);
            },
            setPaused(nextPaused) {
              if (closed) return;
              const value = Boolean(nextPaused);
              if (paused === value) return;
              paused = value;
              if (paused) {
                for (const [id, timer] of restoreTimers) {
                  clearTimeout(timer);
                  dirtyWindows.add(id);
                }
                restoreTimers.clear();
              } else {
                for (const id of [...dirtyWindows]) scheduleRestore(id);
              }
            },
            close: fail
          });
        } else {
          const frame = take(32);
          // Shape requests have no replies. Any protocol error invalidates
          // this connection's cached shapes and switches every window to polling.
          const type = frame[0] & 0x7f;
          if (type === 0 || type === 1 || type === 35) return fail();
          // Chromium X11Window::ResetWindowRegion() asynchronously unshapes ShapeInput
          // on ConfigureNotify after setBounds; coalesce bursts via trailing debounce.
          if (shapeEventBase && type === shapeEventBase && frame[1] === shapeInput &&
              frame[20] === 0 && (frame.readUInt16LE(12) > 0 || frame.readUInt16LE(14) > 0)) {
            scheduleRestore(frame.readUInt32LE(4));
          }
        }
      }
    });
  });
}
