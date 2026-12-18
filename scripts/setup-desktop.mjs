import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { brandElectronRuntime } from './brand-electron.mjs';
import { electronExecutable } from './desktop-pet.mjs';
import { desktopRuntimeDir, writeJson } from './runtime-paths.mjs';

const desktop = JSON.parse(readFileSync(new URL('../desktop/package.json', import.meta.url), 'utf8'));
writeJson(join(desktopRuntimeDir, 'package.json'), {
  name: 'gemini-chan-desktop-runtime', private: true, dependencies: desktop.devDependencies
});
console.log('Installing Electron in %s', desktopRuntimeDir);
const options = { cwd: desktopRuntimeDir, stdio: 'inherit' };
const result = process.platform === 'win32'
  ? spawnSync('npm.cmd install --no-audit --no-fund', { ...options, shell: true })
  : spawnSync('npm', ['install', '--no-audit', '--no-fund'], options);
const installer = join(desktopRuntimeDir, 'node_modules', 'electron', 'install.js');
if (result.error || result.status !== 0) {
  console.error('Install Electron with npm install in %s, then toggle Desktop Pet in Antigravity.', desktopRuntimeDir);
  if (result.error) console.error(result.error.message);
  process.exitCode = result.status ?? 1;
} else if (!electronExecutable(desktopRuntimeDir)) {
  // Electron 45+ ships a separate install-electron script instead of a postinstall hook.
  const download = existsSync(installer) ? spawnSync(process.execPath, [installer], options) : {};
  if (download.error || download.status !== 0 || !electronExecutable(desktopRuntimeDir)) {
    console.error('Download Electron by running node %s, then toggle Desktop Pet in Antigravity.', installer);
    if (download.error) console.error(download.error.message);
    process.exitCode = download.status || 1;
  } else {
    brandElectronRuntime(desktopRuntimeDir, { installRcedit: true });
    console.log('Electron is ready. Toggle Desktop Pet in Antigravity.');
  }
} else {
  brandElectronRuntime(desktopRuntimeDir, { installRcedit: true });
  console.log('Electron is ready. Toggle Desktop Pet in Antigravity.');
}
