// Packs the built app for the installer: writes site/public/release/ and the
// CLI that install.sh and install.ps1 download. Deploy the site to publish it.
//
//   npm run release      (raise "version" in package.json first)

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const release = path.join(root, 'site/public/release');
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const manifest = path.join(release, 'latest.json');
if (existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).version === version && !process.argv.includes('--force')) {
  console.error(`error: ${version} is already packed. Raise "version" in package.json, or pass --force if it was never deployed.`);
  process.exit(1);
}
const run = (command, args, cwd, shell) => {
  if (spawnSync(command, args, { cwd, shell, stdio: 'inherit' }).status !== 0) process.exit(1);
};

rmSync(path.join(root, 'dist'), { recursive: true, force: true });
run('npm run build', [], root, true);
run('npm run build:panel', [], root, true);
rmSync(release, { recursive: true, force: true });
const stage = path.join(release, 'stage');
mkdirSync(path.join(stage, 'scripts'), { recursive: true });
cpSync(path.join(root, 'dist'), path.join(stage, 'dist'), { recursive: true, filter: (file) => !file.endsWith('.test.js') });
for (const file of ['package.json', 'package-lock.json', 'LICENSE', 'scripts/captain.mjs']) copyFileSync(path.join(root, file), path.join(stage, file));
copyFileSync(path.join(root, 'docker/Dockerfile'), path.join(stage, 'Dockerfile'));
// Windows checkouts may hold CRLF, which a shell in the container cannot run.
writeFileSync(path.join(stage, 'entrypoint.sh'), readFileSync(path.join(root, 'entrypoint.sh'), 'utf8').replaceAll('\r\n', '\n'));
const name = `captain-${version}.tgz`;
const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
run(tar, ['-czf', '../' + name, 'dist', 'scripts', 'package.json', 'package-lock.json', 'LICENSE', 'Dockerfile', 'entrypoint.sh'], stage);
rmSync(stage, { recursive: true });
copyFileSync(path.join(root, 'scripts/captain.mjs'), path.join(release, 'captain.mjs'));
const sha256 = createHash('sha256').update(readFileSync(path.join(release, name))).digest('hex');
writeFileSync(manifest, JSON.stringify({ version, sha256 }, null, 2) + '\n');
console.log(`Packed ${name}. Deploy the site to publish it.`);
