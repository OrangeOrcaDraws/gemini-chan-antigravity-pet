import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { inspect } from 'node:util';

const maxBytes = 512 * 1024;

export function createLogger(path) {
  return (message, details) => {
    const context = details === undefined ? '' : ' ' + inspect(details, { depth: 2, maxStringLength: 4096 });
    const line = Buffer.from(`${new Date().toISOString()} ${message}${context}\n`).subarray(0, maxBytes);
    let fd;
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (entry && !entry.isFile()) return;
      const flags = constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
      fd = openSync(path, flags, 0o600);
      const opened = fstatSync(fd);
      const current = lstatSync(path);
      if (!opened.isFile() || !current.isFile() || opened.dev !== current.dev || opened.ino !== current.ino) return;
      if (opened.size + line.length > maxBytes) {
        if (process.platform === 'win32') {
          // A truncate on Windows leaves the append handle pointing at the old
          // end of file, so reopen it and re-verify the target before writing.
          closeSync(fd);
          fd = undefined;
          const next = lstatSync(path, { throwIfNoEntry: false });
          if (!next?.isFile()) return;
          fd = openSync(path, constants.O_CREAT | constants.O_WRONLY | constants.O_TRUNC |
            (constants.O_NOFOLLOW ?? 0), 0o600);
          const replaced = fstatSync(fd);
          const verified = lstatSync(path);
          if (!replaced.isFile() || !verified.isFile() ||
              replaced.dev !== verified.dev || replaced.ino !== verified.ino) return;
          writeFileSync(fd, line);
        } else {
          ftruncateSync(fd, 0);
          writeFileSync(fd, line);
        }
      } else {
        writeFileSync(fd, line);
      }
    } catch (error) {
      console.error('Could not write desktop log:', error.message);
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch {}
      }
    }
  };
}
