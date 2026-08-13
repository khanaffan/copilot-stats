import { copyFileSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const asset = 'src/pricing/pricing.default.json';
const targets = ['dist/pricing/pricing.default.json', 'dist-test/src/pricing/pricing.default.json'];

for (const to of targets) {
  const dest = join(root, to);
  // Only populate build outputs that actually exist.
  if (!existsSync(dirname(dirname(dest)))) continue;
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(join(root, asset), dest);
}

const bin = join(root, 'dist/cli.js');
if (existsSync(bin)) chmodSync(bin, 0o755);

console.log('postbuild: assets copied');
