import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { packVsix } from '../ide/scripts/pack-vsix.mjs';
import { SidecarApp } from '../ide/runtime/sidecar-sdk.mjs';

const require = createRequire(import.meta.url);
const { assembleWebviewHtml, buildSanitizedChildEnv, validateWebviewMessage } = require('../ide/extension.js');

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const loaderUrl = pathToFileURL(join(repoRoot, 'ide', 'runtime', 'register-loader.mjs')).href;

test('IDE security boundaries strip host secrets from child env, validate Webview IPC inputs, and mask internal 500 errors', async () => {
  // 1. Environment allowlist strips CSRF tokens, API keys, IPC hooks, and NODE_OPTIONS
  const childEnv = buildSanitizedChildEnv({
    PATH: '/usr/bin',
    HOME: '/tmp/demo',
    USERPROFILE: 'C:\\Users\\demo',
    SYSTEMROOT: 'C:\\Windows',
    LANG: 'en_US.UTF-8',
    LC_CTYPE: 'UTF-8',
    ANTIGRAVITY_CSRF_TOKEN: 'test-token',
    ANTIGRAVITY_LS_ADDRESS: 'test-host',
    OPENAI_API_KEY: 'test-key',
    GITHUB_TOKEN: 'test-pat',
    VSCODE_IPC_HOOK: 'test-ipc-hook',
    NODE_OPTIONS: '--inspect=0'
  }, { sidecarDataDir: '/tmp/demo/data', platform: 'linux', home: '/tmp/demo' });

  assert.equal(childEnv.ANTIGRAVITY_CSRF_TOKEN, undefined);
  assert.equal(childEnv.ANTIGRAVITY_LS_ADDRESS, undefined);
  assert.equal(childEnv.OPENAI_API_KEY, undefined);
  assert.equal(childEnv.GITHUB_TOKEN, undefined);
  assert.equal(childEnv.VSCODE_IPC_HOOK, undefined);
  assert.equal(childEnv.NODE_OPTIONS, undefined);
  assert.equal(childEnv.HOME, '/tmp/demo');
  assert.equal(childEnv.LC_CTYPE, 'UTF-8');
  assert.equal(childEnv.ANTIGRAVITY_EXECUTABLE_DATA_DIR, '/tmp/demo/data');

  // 2. Webview postMessage boundary rejects dangerous verbs, protocol-relative paths, CRLF, and oversized payloads
  assert.equal(validateWebviewMessage(null).valid, false);
  assert.equal(validateWebviewMessage({ type: 'sidecar-fetch', id: 1, method: 'DELETE', path: '/api/state' }).valid, false);
  assert.equal(validateWebviewMessage({ type: 'sidecar-fetch', id: 1, method: 'GET', path: '//evil.example/x' }).valid, false);
  assert.equal(validateWebviewMessage({ type: 'sidecar-fetch', id: 1, method: 'GET', path: 'http://evil.example/x' }).valid, false);
  assert.equal(validateWebviewMessage({ type: 'sidecar-fetch', id: 1, method: 'GET', path: '/api/state\r\nInjected: 1' }).valid, false);
  assert.equal(validateWebviewMessage({ type: 'sidecar-fetch', id: 1, method: 'POST', path: '/api/action', body: 'x'.repeat(20_000) }).valid, false);
  assert.equal(validateWebviewMessage({ type: 'clipboard-write', id: 2, text: 'x'.repeat(5000) }).valid, false);

  const sanitizedLog = validateWebviewMessage({ type: 'webview-log', level: 'error', message: 'line1\r\nFAKE_LOG_ENTRY' });
  assert.equal(sanitizedLog.valid, true);
  assert.equal(sanitizedLog.message.includes('\n'), false);
  assert.equal(sanitizedLog.message.includes('\r'), false);

  // 3. SidecarApp masks internal exception details and rejects disallowed methods/paths
  const app = new SidecarApp();
  app.api('/api/boom', () => {
    throw new Error('Sensitive internal path /secret/system/file.json');
  }, 'GET');

  const methodBlocked = await app.dispatch({ method: 'PUT', path: '/api/boom' });
  assert.equal(methodBlocked.status, 405);

  const schemeBlocked = await app.dispatch({ method: 'GET', path: '//evil.example/api' });
  assert.equal(schemeBlocked.status, 400);

  const masked500 = await app.dispatch({ method: 'GET', path: '/api/boom' });
  assert.equal(masked500.status, 500);
  const errorBody = Buffer.from(masked500.bodyBase64, 'base64').toString('utf8');
  assert.equal(errorBody, '{"error":"Internal sidecar error"}');
  assert.equal(errorBody.includes('secret'), false);
});

test('Antigravity IDE bridge boots sidecar over zero-port Node IPC, builds valid nonced Webview HTML, and packages VSIX', async (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), 'gemini-chan-ide-fixture-'));
  t.after(() => {
    try { rmSync(sandbox, { recursive: true, force: true }); } catch {}
  });

  let pluginRoot = repoRoot;
  if (process.platform === 'win32') {
    pluginRoot = join(sandbox, 'plugin');
    mkdirSync(pluginRoot);
    for (const entry of ['assets', 'desktop', 'hooks.json', 'plugin.json', 'scripts', 'sidecars', 'unified-config.json']) {
      cpSync(join(repoRoot, entry), join(pluginRoot, entry), {
        recursive: true,
        filter: p => basename(p) !== 'node_modules'
      });
    }
  }

  const sidecarDir = join(pluginRoot, 'sidecars', 'gemini_chan');
  const mainScript = join(sidecarDir, 'main.mjs');
  const runtimeDir = join(sandbox, 'runtime');
  const execDataDir = join(sandbox, 'appData', 'sidecar_data', 'gemini-chan', 'gemini_chan', 'data');
  mkdirSync(join(sandbox, 'appData', 'brain'), { recursive: true });
  mkdirSync(execDataDir, { recursive: true });

  const env = buildSanitizedChildEnv({
    PATH: process.env.PATH || process.env.Path || '',
    SYSTEMROOT: process.env.SYSTEMROOT || process.env.SystemRoot || '',
    WINDIR: process.env.WINDIR || '',
    HOME: sandbox,
    USERPROFILE: sandbox,
    GEMINI_CHAN_DATA_DIR: runtimeDir
  }, { sidecarDataDir: execDataDir, home: sandbox });

  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--import', loaderUrl, mainScript],
    {
      cwd: sidecarDir,
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    }
  );

  t.after(() => {
    if (child.exitCode === null) {
      try { child.kill(); } catch {}
    }
  });

  let nextId = 1;
  const pending = new Map();

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Sidecar ready timeout')), 10000);
    child.on('message', (msg) => {
      if (msg?.type === 'sidecar-ready') {
        clearTimeout(timer);
        resolve();
      } else if (msg?.type === 'sidecar-response') {
        const resolver = pending.get(msg.id);
        if (resolver) {
          pending.delete(msg.id);
          resolver(msg);
        }
      }
    });
    child.once('exit', (code) => reject(new Error(`Unexpected early exit: ${code}`)));
  });

  const call = (method, path, body) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout on ${method} ${path}`));
      }, 10000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.send({ type: 'sidecar-request', id, method, path, body });
    });
  };

  const [indexRes, stylesRes, appRes] = await Promise.all([
    call('GET', '/'),
    call('GET', '/styles.css'),
    call('GET', '/app.js')
  ]);
  assert.equal(indexRes.status, 200);
  assert.equal(stylesRes.status, 200);
  assert.equal(appRes.status, 200);

  const html = Buffer.from(indexRes.bodyBase64, 'base64').toString('utf8');
  const styles = Buffer.from(stylesRes.bodyBase64, 'base64').toString('utf8');
  const appSource = Buffer.from(appRes.bodyBase64, 'base64').toString('utf8');
  const preloadSource = readFileSync(join(repoRoot, 'ide', 'webview', 'preload.js'), 'utf8');

  const assembled = assembleWebviewHtml({
    rawHtml: html,
    stylesSource: styles,
    preloadSource,
    appBundleSource: appSource,
    cspSource: 'vscode-webview://test',
    nonce: 'testNonce123'
  });

  const scriptBlocks = [...assembled.matchAll(/<script nonce="testNonce123">\n([\s\S]*?)\n<\/script>/g)];
  assert.equal(scriptBlocks.length, 2);
  assert.doesNotThrow(() => new vm.Script(scriptBlocks[0][1], { filename: 'inline-preload.js' }));
  assert.doesNotThrow(() => new vm.Script(scriptBlocks[1][1], { filename: 'inline-app.js' }));
  assert.ok(scriptBlocks[1][1].includes('const $ = id => document.getElementById(id);'));

  const actionsRes = await call('GET', '/api/actions');
  assert.equal(actionsRes.status, 200);
  assert.equal(JSON.parse(Buffer.from(actionsRes.bodyBase64, 'base64').toString('utf8')).actions.length, 37);

  const petRes = await call('POST', '/api/action', JSON.stringify({ action: 'pet' }));
  assert.equal(petRes.status, 200);
  const petPayload = JSON.parse(Buffer.from(petRes.bodyBase64, 'base64').toString('utf8'));
  assert.equal(petPayload.petCount, 1);
  assert.equal(petPayload.sfxCue, 'pet');

  const webmRes = await call('GET', '/assets/videos/idle.webm');
  assert.equal(webmRes.status, 200);
  assert.equal(webmRes.headers['content-type'], 'video/webm');
  const webmBytes = Buffer.from(webmRes.bodyBase64, 'base64');
  assert.deepEqual([...webmBytes.subarray(0, 4)], [0x1a, 0x45, 0xdf, 0xa3]);

  const vsixOut = join(sandbox, 'gemini-chan-ide-test.vsix');
  packVsix(vsixOut);
  assert.ok(existsSync(vsixOut));
  const zipBytes = readFileSync(vsixOut);
  assert.deepEqual([...zipBytes.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);

  const exitPromise = new Promise(resolve => child.once('exit', code => resolve(code)));
  child.disconnect();
  assert.equal(await exitPromise, 0);
});
