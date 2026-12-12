'use strict';

const { spawn, spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ALLOWED_CHILD_ENV_KEYS = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA',
  'HOME', 'USER', 'LOGNAME', 'USERPROFILE', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LANGUAGE', 'TZ',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP',
  'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
  'DBUS_SESSION_BUS_ADDRESS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'GEMINI_CHAN_DATA_DIR'
]);

const ALLOWED_METHODS = new Set(['GET', 'POST']);
const MAX_PATH_LENGTH = 512;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_CLIPBOARD_LENGTH = 4 * 1024;
const MAX_LOG_LENGTH = 1024;

function isRegularFileNoSymlink(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function resolvePluginDir() {
  return path.join(os.homedir(), '.gemini', 'config', 'plugins', 'gemini-chan');
}

function resolveSidecarDir() {
  return path.join(resolvePluginDir(), 'sidecars', 'gemini_chan');
}

function resolveRuntimeDir() {
  const custom = process.env.GEMINI_CHAN_DATA_DIR;
  if (custom && path.isAbsolute(custom)) return path.normalize(custom);
  return path.join(os.homedir(), '.antigravity-gemini-chan');
}

function buildEnhancedPath(baseEnv, platform = process.platform, home = os.homedir()) {
  const sep = platform === 'win32' ? ';' : ':';
  const existing = baseEnv.PATH ?? (platform === 'win32' ? baseEnv.Path : '') ?? '';
  const parts = String(existing).split(sep).filter(Boolean);
  const geminiBin = path.join(home, '.gemini', 'bin');
  const localBin = path.join(home, '.local', 'bin');
  const localAgyBin = baseEnv.LOCALAPPDATA
    ? path.join(baseEnv.LOCALAPPDATA, 'agy', 'bin')
    : null;
  for (const extra of [localAgyBin, geminiBin, localBin]) {
    if (extra && fs.existsSync(extra) && !parts.includes(extra)) {
      parts.unshift(extra);
    }
  }
  return parts.join(sep);
}

function buildSanitizedChildEnv(baseEnv, { sidecarDataDir, electronNode = false, platform = process.platform, home = os.homedir() } = {}) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (typeof value !== 'string') continue;
    const normalized = platform === 'win32' ? key.toUpperCase() : key;
    if (ALLOWED_CHILD_ENV_KEYS.has(normalized) || ALLOWED_CHILD_ENV_KEYS.has(key) || /^LC_[A-Z_]+$/.test(normalized)) {
      env[key] = value;
    }
  }
  const enhancedPath = buildEnhancedPath(baseEnv || {}, platform, home);
  env.PATH = enhancedPath;
  if (platform === 'win32') {
    delete env.Path;
    env.PATH = enhancedPath;
  }
  if (sidecarDataDir) {
    env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = sidecarDataDir;
  }
  if (electronNode) {
    env.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete env.ELECTRON_RUN_AS_NODE;
  }
  return env;
}

function validateWebviewMessage(msg) {
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
    return { valid: false, reason: 'Malformed message envelope' };
  }

  if (msg.type === 'sidecar-fetch') {
    if (!Number.isSafeInteger(msg.id) || msg.id <= 0) {
      return { valid: false, reason: 'Invalid request id' };
    }
    const method = String(msg.method || 'GET').toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      return { valid: false, id: msg.id, reason: 'Method not allowed' };
    }
    if (typeof msg.path !== 'string' || !msg.path.startsWith('/') || msg.path.startsWith('//') ||
        msg.path.length > MAX_PATH_LENGTH || /[\r\n\x00]/.test(msg.path)) {
      return { valid: false, id: msg.id, reason: 'Invalid request path' };
    }
    if (msg.body !== undefined && (typeof msg.body !== 'string' || Buffer.byteLength(msg.body, 'utf8') > MAX_BODY_BYTES)) {
      return { valid: false, id: msg.id, reason: 'Request body exceeds limit' };
    }
    return { valid: true, type: 'sidecar-fetch', id: msg.id, method, path: msg.path, body: msg.body };
  }

  if (msg.type === 'clipboard-write') {
    if (!Number.isSafeInteger(msg.id) || msg.id <= 0) {
      return { valid: false, reason: 'Invalid clipboard request id' };
    }
    if (typeof msg.text !== 'string' || msg.text.length > MAX_CLIPBOARD_LENGTH) {
      return { valid: false, id: msg.id, reason: 'Clipboard payload exceeds limit' };
    }
    return { valid: true, type: 'clipboard-write', id: msg.id, text: msg.text };
  }

  if (msg.type === 'webview-log') {
    const level = msg.level === 'error' ? 'error' : 'info';
    const sanitized = String(msg.message ?? '')
      .slice(0, MAX_LOG_LENGTH)
      .replace(/[\r\n\x00-\x1f\x7f]/g, ' ');
    return { valid: true, type: 'webview-log', level, message: sanitized };
  }

  return { valid: false, reason: 'Unsupported message type' };
}

function resolveNodeExecutable(output) {
  const candidates = [];
  const savedNodePath = path.join(resolveRuntimeDir(), 'node-path');
  if (isRegularFileNoSymlink(savedNodePath)) {
    try {
      const recorded = fs.readFileSync(savedNodePath, 'utf8').trim();
      if (recorded && path.isAbsolute(recorded) && isRegularFileNoSymlink(recorded)) {
        candidates.push(recorded);
      }
    } catch {}
  }

  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    candidates.push(path.join(programFiles, 'nodejs', 'node.exe'));
    const whereRes = spawnSync('where.exe', ['node'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
      shell: false
    });
    if (whereRes.status === 0 && whereRes.stdout) {
      for (const line of whereRes.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed && path.isAbsolute(trimmed)) candidates.push(trimmed);
      }
    }
  } else {
    const whichRes = spawnSync('which', ['node'], { encoding: 'utf8', timeout: 3000, shell: false });
    if (whichRes.status === 0 && whichRes.stdout) {
      const trimmed = whichRes.stdout.trim();
      if (trimmed && path.isAbsolute(trimmed)) candidates.push(trimmed);
    }
    candidates.push('/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node');
  }

  for (const bin of new Set(candidates)) {
    if (!isRegularFileNoSymlink(bin)) continue;
    try {
      const check = spawnSync(bin, ['-p', 'process.versions.node'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 3000,
        shell: false
      });
      if (check.status === 0 && check.stdout) {
        const [major, minor] = check.stdout.trim().split('.').map(Number);
        if (major > 22 || (major === 22 && minor >= 12)) {
          return { executable: bin, electronNode: false };
        }
      }
    } catch {}
  }

  output?.appendLine('[Gemini-chan IDE] System Node >=22.12 not found; falling back to ELECTRON_RUN_AS_NODE.');
  return { executable: process.execPath, electronNode: true };
}

function escapeInlineStyle(css) {
  return String(css).replace(/<\/style/gi, '<\\/style');
}

function escapeInlineScript(js) {
  return String(js).replace(/<\/script/gi, '<\\/script');
}

class SidecarBridgeProcess {
  constructor(extensionPath, output) {
    this.extensionPath = extensionPath;
    this.output = output;
    this.child = null;
    this.readyPromise = null;
    this.nextId = 1;
    this.pending = new Map();
    this.disposed = false;
  }

  ensureStarted() {
    if (this.disposed) {
      return Promise.reject(new Error('Sidecar bridge is disposed.'));
    }
    if (this.child && this.child.connected && this.readyPromise) {
      return this.readyPromise;
    }
    return this._spawn();
  }

  _spawn() {
    this.stop();

    const sidecarDir = resolveSidecarDir();
    const mainScript = path.join(sidecarDir, 'main.mjs');
    if (!isRegularFileNoSymlink(mainScript)) {
      return Promise.reject(new Error('Gemini-chan plugin main.mjs not found in ~/.gemini/config/plugins/gemini-chan.'));
    }

    const loaderScript = path.join(this.extensionPath, 'runtime', 'register-loader.mjs');
    const loaderUrl = pathToFileURL(loaderScript).href;
    const { executable, electronNode } = resolveNodeExecutable(this.output);

    const sidecarDataDir = path.join(
      os.homedir(),
      '.gemini',
      'antigravity',
      'sidecar_data',
      'gemini-chan',
      'gemini_chan',
      'data'
    );
    try {
      fs.mkdirSync(sidecarDataDir, { recursive: true, mode: 0o700 });
    } catch {}

    const env = buildSanitizedChildEnv(process.env, { sidecarDataDir, electronNode });

    this.output.appendLine('[Gemini-chan IDE] Launching isolated sidecar process.');
    const child = spawn(
      executable,
      ['--disable-warning=ExperimentalWarning', '--import', loaderUrl, mainScript],
      {
        cwd: sidecarDir,
        env,
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc']
      }
    );
    this.child = child;

    if (child.stdout) {
      child.stdout.on('data', chunk => {
        this.output.appendLine(`[sidecar] ${String(chunk).trimEnd()}`);
      });
    }
    if (child.stderr) {
      child.stderr.on('data', chunk => {
        this.output.appendLine(`[sidecar:err] ${String(chunk).trimEnd()}`);
      });
    }

    this.readyPromise = new Promise((resolve, reject) => {
      let settled = false;
      const startupTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.stop();
          reject(new Error('Timed out waiting for Gemini-chan sidecar startup.'));
        }
      }, 10000);

      child.on('message', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'sidecar-ready') {
          if (!settled) {
            settled = true;
            clearTimeout(startupTimer);
            this.output.appendLine('[Gemini-chan IDE] Sidecar ready.');
            resolve();
          }
          return;
        }
        if (msg.type === 'sidecar-response') {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          entry.resolve(msg);
        }
      });

      const onExit = (code, signal) => {
        clearTimeout(startupTimer);
        if (this.child === child) {
          this.child = null;
          this.readyPromise = null;
        }
        const reason = `Sidecar exited (code=${code}, signal=${signal})`;
        this.output.appendLine(`[Gemini-chan IDE] ${reason}`);
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error(reason));
        }
        this.pending.clear();
        if (!settled) {
          settled = true;
          reject(new Error(reason));
        }
      };

      child.once('exit', onExit);
      child.once('error', (err) => {
        clearTimeout(startupTimer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });

    return this.readyPromise;
  }

  async request(method, requestPath, body) {
    await this.ensureStarted();
    if (!this.child || !this.child.connected) {
      throw new Error('Sidecar IPC channel disconnected.');
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Sidecar request timed out: ${method} ${requestPath}`));
      }, 15000);

      this.pending.set(id, { resolve, reject, timer });
      this.child.send({
        type: 'sidecar-request',
        id,
        method,
        path: requestPath,
        body
      });
    });
  }

  stop() {
    const child = this.child;
    this.child = null;
    this.readyPromise = null;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Sidecar stopped.'));
    }
    this.pending.clear();
    if (child) {
      try {
        if (child.connected) child.disconnect();
      } catch {}
      try {
        child.kill();
      } catch {}
    }
  }

  dispose() {
    this.disposed = true;
    this.stop();
  }
}

function assembleWebviewHtml({ rawHtml, stylesSource, preloadSource, appBundleSource, cspSource, nonce }) {
  const csp = [
    "default-src 'none'",
    `style-src ${cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}' ${cspSource}`,
    `img-src ${cspSource} blob: data:`,
    `media-src ${cspSource} blob: data:`,
    `font-src ${cspSource} data:`
  ].join('; ');

  const themeBridgeCss = `
    :root {
      --background: var(--vscode-sideBar-background, #f5f7fb);
      --foreground: var(--vscode-sideBar-foreground, #1d2534);
      --card: var(--vscode-editorWidget-background, var(--background));
      --border: var(--vscode-sideBarSectionHeader-border, var(--vscode-panel-border));
      --muted-foreground: var(--vscode-descriptionForeground);
      --ring: var(--vscode-focusBorder);
    }
    :root[data-theme="dark"] {
      --background: var(--vscode-sideBar-background, #191f2b);
      --foreground: var(--vscode-sideBar-foreground, #e4ebf7);
    }
  `;

  return rawHtml
    .replace(
      '<meta charset="utf-8">',
      () => `<meta charset="utf-8">\n  <meta http-equiv="Content-Security-Policy" content="${csp}">`
    )
    .replace(
      '<link rel="stylesheet" href="/styles.css">',
      () => `<style nonce="${nonce}">${escapeInlineStyle(themeBridgeCss)}\n${escapeInlineStyle(stylesSource)}</style>`
    )
    .replace(
      '<script src="/preload.js"></script>',
      () => `<script nonce="${nonce}">\n${escapeInlineScript(preloadSource)}\n</script>`
    )
    .replace(
      '<script src="/app.js"></script>',
      () => `<script nonce="${nonce}">\n${escapeInlineScript(appBundleSource)}\n</script>`
    );
}

class GeminiChanSidebarProvider {
  constructor(vscodeApi, context, bridge, output) {
    this.vscode = vscodeApi;
    this.context = context;
    this.bridge = bridge;
    this.output = output;
    this.currentView = null;
  }

  async resolveWebviewView(webviewView) {
    this.currentView = webviewView;
    const pluginDir = resolvePluginDir();

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        this.context.extensionUri,
        this.vscode.Uri.file(pluginDir)
      ]
    };

    webviewView.webview.onDidReceiveMessage(async (rawMsg) => {
      const checked = validateWebviewMessage(rawMsg);
      if (!checked.valid) {
        if (checked.id && rawMsg?.type === 'sidecar-fetch') {
          await webviewView.webview.postMessage({
            type: 'sidecar-fetch-response',
            id: checked.id,
            error: checked.reason
          });
        } else if (checked.id && rawMsg?.type === 'clipboard-write') {
          await webviewView.webview.postMessage({
            type: 'clipboard-write-response',
            id: checked.id,
            error: checked.reason
          });
        }
        return;
      }

      if (checked.type === 'webview-log') {
        this.output.appendLine(`[webview:${checked.level}] ${checked.message}`);
        return;
      }

      if (checked.type === 'sidecar-fetch') {
        try {
          const reply = await this.bridge.request(checked.method, checked.path, checked.body);
          await webviewView.webview.postMessage({
            type: 'sidecar-fetch-response',
            id: checked.id,
            status: reply.status,
            headers: reply.headers,
            bodyBase64: reply.bodyBase64
          });
        } catch {
          await webviewView.webview.postMessage({
            type: 'sidecar-fetch-response',
            id: checked.id,
            error: 'Sidecar request failed'
          });
        }
        return;
      }

      if (checked.type === 'clipboard-write') {
        try {
          await this.vscode.env.clipboard.writeText(checked.text);
          await webviewView.webview.postMessage({
            type: 'clipboard-write-response',
            id: checked.id
          });
        } catch {
          await webviewView.webview.postMessage({
            type: 'clipboard-write-response',
            id: checked.id,
            error: 'Clipboard write failed'
          });
        }
      }
    });

    await this.renderView(webviewView);
  }

  async renderView(webviewView) {
    try {
      const [indexReply, stylesReply, bundleReply] = await Promise.all([
        this.bridge.request('GET', '/'),
        this.bridge.request('GET', '/styles.css'),
        this.bridge.request('GET', '/app.js')
      ]);

      if (indexReply.status !== 200 || stylesReply.status !== 200 || bundleReply.status !== 200) {
        throw new Error(
          `Failed to load Gemini-chan assets (index=${indexReply.status}, styles=${stylesReply.status}, app=${bundleReply.status})`
        );
      }

      const rawHtml = Buffer.from(indexReply.bodyBase64, 'base64').toString('utf8');
      const stylesSource = Buffer.from(stylesReply.bodyBase64, 'base64').toString('utf8');
      const appBundleSource = Buffer.from(bundleReply.bodyBase64, 'base64').toString('utf8');
      const preloadPath = path.join(this.context.extensionPath, 'webview', 'preload.js');
      const preloadSource = fs.readFileSync(preloadPath, 'utf8');

      const nonce = randomBytes(18).toString('base64url');
      webviewView.webview.html = assembleWebviewHtml({
        rawHtml,
        stylesSource,
        preloadSource,
        appBundleSource,
        cspSource: webviewView.webview.cspSource,
        nonce
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Sidecar startup failed';
      this.output.appendLine(`[Gemini-chan IDE] Render error: ${message}`);
      webviewView.webview.html = this._errorHtml();
    }
  }

  async reload() {
    this.bridge.stop();
    if (this.currentView) {
      await this.renderView(this.currentView);
    }
  }

  _errorHtml() {
    return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><style>
  body { font: 13px/1.5 system-ui, sans-serif; padding: 16px; color: var(--vscode-sideBar-foreground); background: var(--vscode-sideBar-background); }
  .card { border: 1px solid var(--vscode-panel-border, #444); border-radius: 10px; padding: 12px; }
  code { word-break: break-all; }
</style></head>
<body>
  <div class="card">
    <strong>Gemini-chan Sidebar could not start</strong>
    <p>Ensure Gemini-chan is installed at <code>~/.gemini/config/plugins/gemini-chan</code> and click the refresh icon above.</p>
  </div>
</body>
</html>`;
  }
}

let activeBridge = null;

function activate(context) {
  const vscode = require('vscode');
  const output = vscode.window.createOutputChannel('Gemini-chan IDE');
  const bridge = new SidecarBridgeProcess(context.extensionPath, output);
  activeBridge = bridge;
  const provider = new GeminiChanSidebarProvider(vscode, context, bridge, output);

  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 98);
  statusItem.text = '$(sparkle) Gemini-chan';
  statusItem.tooltip = 'Open Gemini-chan Sidebar Panel';
  statusItem.command = 'gemini-chan-ide.openPanel';
  statusItem.show();

  context.subscriptions.push(
    output,
    statusItem,
    { dispose: () => bridge.dispose() },
    vscode.window.registerWebviewViewProvider('geminiChanSidebar', provider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    vscode.commands.registerCommand('gemini-chan-ide.openPanel', async () => {
      await vscode.commands.executeCommand('geminiChanSidebar.focus');
    }),
    vscode.commands.registerCommand('gemini-chan-ide.restartSidecar', async () => {
      await provider.reload();
    })
  );
}

function deactivate() {
  if (activeBridge) {
    activeBridge.dispose();
    activeBridge = null;
  }
}

module.exports = {
  activate,
  deactivate,
  assembleWebviewHtml,
  buildSanitizedChildEnv,
  validateWebviewMessage
};
