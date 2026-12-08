import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse } from 'node:path';
import { promisify } from 'node:util';
import { emptyQuota, parseQuota } from './quota.mjs';

const execFileAsync = promisify(execFile);

const childEnvKeys = new Set([
  'HOME', 'USER', 'LOGNAME', 'USERPROFILE', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'SYSTEMROOT', 'WINDIR', 'PROGRAMDATA',
  'TMPDIR', 'TMP', 'TEMP',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_COLLATE', 'LC_MESSAGES', 'LC_MONETARY',
  'LC_NUMERIC', 'LC_TIME', 'LC_ADDRESS', 'LC_IDENTIFICATION', 'LC_MEASUREMENT',
  'LC_NAME', 'LC_PAPER', 'LC_TELEPHONE', 'TZ',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR'
]);

function isAbsolutePath(path) {
  return typeof path === 'string' && isAbsolute(path) &&
    (process.platform !== 'win32' || parse(path).root.length > 1);
}

function absolutePathEntries(path, separator) {
  return (path ?? '').split(separator).map(dir => dir.trim().replace(/^"+|"+$/g, ''))
    .filter(isAbsolutePath);
}

export function resolveAgyExecutable({
  env = process.env, home = homedir(), platform = process.platform
} = {}) {
  const windows = platform === 'win32';
  const name = windows ? 'agy.exe' : 'agy';
  const pathDirs = absolutePathEntries(env.PATH ?? (windows ? env.Path : undefined), windows ? ';' : ':');
  const defaults = windows
    ? [
      isAbsolutePath(env.LOCALAPPDATA) && join(env.LOCALAPPDATA, 'agy', 'bin'),
      isAbsolutePath(home) && join(home, 'AppData', 'Local', 'agy', 'bin')
    ].filter(Boolean)
    : isAbsolutePath(home) ? [join(home, '.local', 'bin')] : [];
  const fallbacks = platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin']
    : platform === 'linux' ? ['/usr/local/bin'] : [];
  for (const directory of new Set([...defaults, ...pathDirs, ...fallbacks])) {
    const candidate = join(directory, name);
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, platform === 'win32' ? constants.F_OK : constants.X_OK);
        return candidate;
      }
    } catch {}
  }
}

export async function fetchAgyQuota({
  executable, runFile = execFileAsync, timeoutMs = 15_000, env = process.env, home = homedir(), platform = process.platform
} = {}) {
  const command = executable ?? resolveAgyExecutable({ env, home, platform });
  if (!isAbsolutePath(command)) return emptyQuota;
  const windows = platform === 'win32';
  const separator = windows ? ';' : ':';
  const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    childEnvKeys.has(windows ? key.toUpperCase() : key)));
  const pathDirs = absolutePathEntries(env.PATH ?? (windows ? env.Path : undefined), separator);
  const commandDir = dirname(command);
  if (isAbsolutePath(commandDir) && !pathDirs.includes(commandDir)) pathDirs.push(commandDir);
  childEnv.PATH = pathDirs.join(separator);
  try {
    const { stdout } = await runFile(command, ['usage', '--json'], {
      env: childEnv, timeout: timeoutMs, maxBuffer: 256 * 1024, windowsHide: true
    });
    return parseQuota(JSON.parse(stdout));
  } catch (error) {
    const detail = `${error?.stderr || ''} ${error?.message || ''}`;
    const unsupportedUsage = !error?.killed &&
      (error?.code === 2 || /unexpected argument.*usage|unknown (?:command|subcommand).*usage/i.test(detail));
    if (!unsupportedUsage) return emptyQuota;
    try {
      const { stdout } = await runFile(command, ['-p', '/usage', '--output-format', 'json'], {
        env: childEnv, timeout: timeoutMs === 15_000 ? 45_000 : timeoutMs, maxBuffer: 512 * 1024, windowsHide: true
      });
      return parseQuota(JSON.parse(stdout));
    } catch {
      return emptyQuota;
    }
  }
}
