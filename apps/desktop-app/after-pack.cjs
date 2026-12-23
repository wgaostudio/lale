const { execFileSync } = require('node:child_process');
const { copyFileSync, existsSync, writeFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { dirname, join } = require('node:path');

exports.default = async ({ appOutDir, packager, electronPlatformName }) => {
  if (electronPlatformName !== 'darwin') return;
  const app = join(appOutDir, `${packager.appInfo.productFilename}.app`);
  const run = (command, args) => execFileSync(command, args, { maxBuffer: 64 * 1024 * 1024 });

  // electron-builder drops the notices Electron and Chromium ask to be shipped
  // with them. They are in the Electron download it has just unpacked.
  const electron = dirname(require.resolve('electron/package.json'));
  const { version } = require('electron/package.json');
  const cache = process.env.ELECTRON_CACHE ?? join(homedir(), 'Library', 'Caches', 'electron');
  const download = join(cache, `electron-v${version}-darwin-arm64.zip`);
  if (!existsSync(download)) throw new Error(`Cannot add Chromium's license notices: ${download} is missing`);
  const resources = join(app, 'Contents', 'Resources');
  writeFileSync(join(resources, 'LICENSES.chromium.html'), run('unzip', ['-p', download, 'LICENSES.chromium.html']));
  copyFileSync(join(electron, 'LICENSE'), join(resources, 'LICENSE.electron.txt'));

  // Without a Developer ID, electron-builder leaves Electron's own signature on
  // an app whose contents it has changed. That signature no longer matches, and
  // macOS calls a downloaded app like that "damaged", with no way to open it.
  // An ad-hoc signature is valid: a download is still blocked at first launch,
  // but Privacy & Security then offers Open Anyway.
  run('codesign', ['--force', '--deep', '--sign', '-', app]);
  run('codesign', ['--verify', '--deep', '--strict', app]);
};
