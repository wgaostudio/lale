import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

// Gathers what a GitHub release needs into release/, with the checksums
// install.sh verifies. Tag the release v<version>: the installer finds the
// files by that name.
const root = fileURLToPath(new URL('..', import.meta.url));
const versionOf = (path) => JSON.parse(readFileSync(join(root, path), 'utf8')).version;
const version = versionOf('apps/desktop-app/package.json');
if (versionOf('apps/extension/package.json') !== version) throw new Error('The app and the extension have different versions.');

const files = [
  ['apps/desktop-app/release', `lale-${version}-arm64.zip`],
  ['apps/desktop-app/release', `lale-${version}-arm64.dmg`],
  ['apps/extension/release', `lale-extension-${version}.zip`],
];
const out = join(root, 'release');
rmSync(out, { recursive: true, force: true });
mkdirSync(out);
const sums = files.map(([dir, name]) => {
  copyFileSync(join(root, dir, name), join(out, name));
  return `${createHash('sha256').update(readFileSync(join(out, name))).digest('hex')}  ${name}\n`;
});
writeFileSync(join(out, 'SHA256SUMS'), sums.join(''));
console.log(`release/ holds v${version}:\n${sums.join('')}`);
