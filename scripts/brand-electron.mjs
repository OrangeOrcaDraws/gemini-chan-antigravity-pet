// @author zhongzhaorui
// Unifies macOS (Gemini-chan.app) and Windows (Gemini-chan.exe) Electron runtime branding.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultWinIconPath = fileURLToPath(new URL('../desktop/icon.ico', import.meta.url));
const defaultMacIconPath = fileURLToPath(new URL('../assets/logo.png', import.meta.url));

function findRceditBin(runtimeDir) {
  const base = join(runtimeDir, 'node_modules', 'rcedit', 'bin');
  const candidates = process.arch === 'x64' ? ['rcedit-x64.exe', 'rcedit.exe'] : ['rcedit.exe', 'rcedit-x64.exe'];
  return candidates.map(name => join(base, name)).find(path => existsSync(path));
}

function escapeXml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function updateMacInfoPlist(plistXml, entries) {
  let next = String(plistXml ?? '');
  for (const [key, value] of Object.entries(entries)) {
    if (value == null) continue;
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const replacement = `<key>${key}</key>\n\t<string>${escapeXml(value)}</string>`;
    const pattern = new RegExp(`<key>${escapedKey}</key>\\s*<string>[^<]*</string>`);
    if (pattern.test(next)) {
      next = next.replace(pattern, replacement);
    } else {
      const dictClose = next.lastIndexOf('</dict>');
      if (dictClose >= 0) {
        next = next.slice(0, dictClose) + `\t${replacement}\n` + next.slice(dictClose);
      }
    }
  }
  return next;
}

function generateMacIcns(iconPngPath, destIcnsPath, runCmd = spawnSync) {
  if (!existsSync(iconPngPath)) return false;
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-chan-icns-'));
  const iconsetDir = join(tempDir, 'gemini-chan.iconset');
  try {
    mkdirSync(iconsetDir, { recursive: true });
    const sizes = [
      ['icon_16x16.png', 16],
      ['icon_16x16@2x.png', 32],
      ['icon_32x32.png', 32],
      ['icon_32x32@2x.png', 64],
      ['icon_128x128.png', 128],
      ['icon_128x128@2x.png', 256],
      ['icon_256x256.png', 256],
      ['icon_256x256@2x.png', 512]
    ];
    for (const [name, px] of sizes) {
      const res = runCmd('sips', ['-z', String(px), String(px), iconPngPath, '--out', join(iconsetDir, name)], {
        stdio: 'ignore'
      });
      if (res.error || res.status !== 0) return false;
    }
    const icnsRes = runCmd('iconutil', ['-c', 'icns', iconsetDir, '-o', destIcnsPath], { stdio: 'ignore' });
    return !icnsRes.error && icnsRes.status === 0 && existsSync(destIcnsPath);
  } catch {
    return false;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function brandWindowsElectron(runtimeDir, {
  iconPath = defaultWinIconPath,
  platform = process.platform,
  installRcedit = false
} = {}) {
  if (platform !== 'win32') return false;
  const electronDir = join(runtimeDir, 'node_modules', 'electron');
  const distDir = join(electronDir, 'dist');
  const sourceExe = join(distDir, 'electron.exe');
  const brandedExe = join(distDir, 'Gemini-chan.exe');
  const pathFile = join(electronDir, 'path.txt');
  const hasSource = existsSync(sourceExe);
  const hasBranded = existsSync(brandedExe);
  if ((!hasSource && !hasBranded) || !existsSync(iconPath)) return false;

  const iconMtime = statSync(iconPath).mtimeMs;
  const srcMtime = hasSource ? statSync(sourceExe).mtimeMs : 0;
  const destMtime = hasBranded ? statSync(brandedExe).mtimeMs : 0;
  const upToDate = hasBranded && destMtime >= iconMtime && (!hasSource || destMtime >= srcMtime);

  if (upToDate) {
    if (hasSource) {
      try { rmSync(sourceExe, { force: true }); } catch {}
    }
    try { writeFileSync(pathFile, 'Gemini-chan.exe'); } catch {}
    return true;
  }

  let rceditBin = findRceditBin(runtimeDir);
  if (!rceditBin && installRcedit) {
    spawnSync('npm.cmd install --no-audit --no-fund --no-save rcedit', { cwd: runtimeDir, shell: true, stdio: 'inherit' });
    rceditBin = findRceditBin(runtimeDir);
  }
  if (!rceditBin) return false;

  if (hasSource) {
    if (hasBranded) rmSync(brandedExe, { force: true });
    renameSync(sourceExe, brandedExe);
  }
  const res = spawnSync(rceditBin, [
    brandedExe,
    '--set-icon', iconPath,
    '--set-version-string', 'FileDescription', 'Gemini-chan',
    '--set-version-string', 'ProductName', 'Gemini-chan',
    '--set-version-string', 'InternalName', 'Gemini-chan',
    '--set-version-string', 'OriginalFilename', 'Gemini-chan.exe',
    '--set-version-string', 'CompanyName', 'Gemini-chan'
  ], { stdio: 'ignore', windowsHide: true });
  if (res.error || res.status !== 0) return false;
  writeFileSync(pathFile, 'Gemini-chan.exe');
  return true;
}

export function brandMacosElectron(runtimeDir, {
  iconPath = defaultMacIconPath,
  platform = process.platform,
  runCmd = spawnSync
} = {}) {
  if (platform !== 'darwin') return false;
  const electronDir = join(runtimeDir, 'node_modules', 'electron');
  const distDir = join(electronDir, 'dist');
  const sourceApp = join(distDir, 'Electron.app');
  const brandedApp = join(distDir, 'Gemini-chan.app');
  const brandedRel = join('Gemini-chan.app', 'Contents', 'MacOS', 'Gemini-chan');
  const brandedBin = join(distDir, brandedRel);
  const pathFile = join(electronDir, 'path.txt');

  const hasSource = existsSync(sourceApp);
  const hasBranded = existsSync(brandedBin);
  if (!hasSource && !hasBranded) return false;

  const iconMtime = existsSync(iconPath) ? statSync(iconPath).mtimeMs : 0;
  const srcMtime = hasSource ? statSync(sourceApp).mtimeMs : 0;
  const destMtime = hasBranded ? statSync(brandedBin).mtimeMs : 0;
  const upToDate = hasBranded && destMtime >= iconMtime && (!hasSource || destMtime >= srcMtime);

  if (upToDate) {
    if (hasSource) {
      try { rmSync(sourceApp, { recursive: true, force: true }); } catch {}
    }
    try { writeFileSync(pathFile, brandedRel); } catch {}
    return true;
  }

  if (hasSource) {
    if (existsSync(brandedApp)) rmSync(brandedApp, { recursive: true, force: true });
    renameSync(sourceApp, brandedApp);
  }
  const sourceBin = join(brandedApp, 'Contents', 'MacOS', 'Electron');
  if (existsSync(sourceBin)) {
    renameSync(sourceBin, brandedBin);
  }
  if (!existsSync(brandedBin)) return false;

  const resourcesDir = join(brandedApp, 'Contents', 'Resources');
  let iconFileName;
  if (existsSync(iconPath) && existsSync(resourcesDir)) {
    const destIcns = join(resourcesDir, 'gemini-chan.icns');
    if (generateMacIcns(iconPath, destIcns, runCmd)) {
      rmSync(join(resourcesDir, 'electron.icns'), { force: true });
      iconFileName = 'gemini-chan.icns';
    }
  }

  const plistPath = join(brandedApp, 'Contents', 'Info.plist');
  if (existsSync(plistPath)) {
    const original = readFileSync(plistPath, 'utf8');
    const updated = updateMacInfoPlist(original, {
      CFBundleExecutable: 'Gemini-chan',
      CFBundleName: 'Gemini-chan',
      CFBundleDisplayName: 'Gemini-chan',
      CFBundleIdentifier: 'com.geminichan.desktop',
      ...(iconFileName ? { CFBundleIconFile: iconFileName } : {})
    });
    if (updated !== original) writeFileSync(plistPath, updated, 'utf8');
  }

  // Re-sign ad-hoc after renaming the executable and editing Info.plist.
  runCmd('codesign', ['--force', '--deep', '--sign', '-', brandedApp], { stdio: 'ignore' });
  writeFileSync(pathFile, brandedRel);
  return true;
}

export function brandLinuxElectron(runtimeDir, {
  platform = process.platform
} = {}) {
  if (platform !== 'linux') return false;
  const electronDir = join(runtimeDir, 'node_modules', 'electron');
  const distDir = join(electronDir, 'dist');
  const sourceBin = join(distDir, 'electron');
  const brandedBin = join(distDir, 'gemini-chan');
  const pathFile = join(electronDir, 'path.txt');
  const hasSource = existsSync(sourceBin);
  const hasBranded = existsSync(brandedBin);
  if (!hasSource && !hasBranded) return false;

  if (hasSource) {
    if (hasBranded) rmSync(brandedBin, { force: true });
    renameSync(sourceBin, brandedBin);
  }
  writeFileSync(pathFile, 'gemini-chan');
  return true;
}

export function brandElectronRuntime(runtimeDir, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') return brandWindowsElectron(runtimeDir, options);
  if (platform === 'darwin') return brandMacosElectron(runtimeDir, options);
  if (platform === 'linux') return brandLinuxElectron(runtimeDir, options);
  return false;
}

try {
  if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
    const args = process.argv.slice(2);
    const installRcedit = args.includes('--install-rcedit');
    const targetDir = args.find(arg => !arg.startsWith('-'));
    if (!targetDir) {
      console.error('Usage: node scripts/brand-electron.mjs <runtime-dir> [--install-rcedit]');
      process.exitCode = 2;
    } else {
      const ok = brandElectronRuntime(targetDir, { installRcedit });
      console.log(ok ? `Branded Electron runtime in ${targetDir}` : `No branding changes applied in ${targetDir}`);
    }
  }
} catch {}
