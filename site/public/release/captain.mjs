#!/usr/bin/env node
// The `captain` command: installs, updates and runs Captain from captain.udp.re, in Docker.
//
//   captain start | password | update | autoupdate on|off | version
//
// Layout of ~/.captain (CAPTAIN_HOME):
//   app/<version>/   one folder per version, from which the image captain-app:<version> is
//                    built; the current and previous of both are kept
//   current          the version in use
//   .env, out/       settings, run records and the panel's sign-in; an update never touches them
//
// Limits:
//   - a new version is built beside the old one and must answer its health
//     check before `current` moves, so a failed update changes nothing
//   - the sha256 catches a damaged download. It comes from the same site as the
//     package, so it does not protect against that site being compromised
//   - automatic updates run only while `captain start` runs

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';

const SITE = (process.env.CAPTAIN_SITE ?? 'https://captain.udp.re').replace(/\/+$/, '');
const HOME = path.resolve(process.env.CAPTAIN_HOME ?? path.join(os.homedir(), '.captain'));
const APP = path.join(HOME, 'app');
const CURRENT = path.join(HOME, 'current');
const OUT = path.join(HOME, 'out');
const ENV_FILE = path.join(HOME, '.env');
const IMAGE = 'captain-app';
const CONTAINER = 'captain-app';
const NO_AUTO = path.join(HOME, 'autoupdate-off');
const WIN = process.platform === 'win32';
const VERSION = /^\d+\.\d+\.\d+$/;
const MINUTE = 60_000;
// A finished task stays readable for 10 minutes, so restart only after that.
const IDLE_CHECKS = 11;

const ENV_TEMPLATE = `# Captain settings: https://captain.udp.re/guides/configuration/
OPENROUTER_API_KEY=
CAPTAIN_MODEL_URL=https://openrouter.ai
CAPTAIN_MODEL=liquid/d1.3
`;

// Two pixels per character cell. K body, W white, B blue, T the terminal's own text color.
const LOGO = `
................K..........................................................
...............KK..........................................................
..............KKK..............KK...KK.....................................
..............KKK..............KKK.KKK.....................................
.............KKKKK..............KKKKK...BBB...............T.........T......
.......KKKKKKKKKKKKKK............KKK...B...B..............T................
....KKKKKKKKKKKKKKKKKKKK........KKKKK..B......BBB..BBBB..TTTT..TTT..T.TTTT.
..KKKKWWWWKKKKKKKKKKKKKKKKK.....KKKKK..B.........B.B...B..T.......T.T.T...T
.KKKKWWWWWKKKKKKKKKKKKKKKKKKKKKKKKK....B......BBBB.B...B..T....TTTT.T.T...T
KKKEKKWWWKKKKKKKKKKWWWWKKKKKKKKKKK.....B...B.B...B.B...B..T...T...T.T.T...T
KKKKKKKKKKKKKKKKKWWWWKKKKKKKKKK.........BBB...BBBB.BBBB....TT..TTTT.T.T...T
.WWWWWWWWKKKKKKKKKKKKWWWKKKK.......................B.......................
..WWWWWWWWWKKKKWWWWWWWWKK..........................B.......................
....WWWWWWWKKKKKWWWWW......................................................
............KKKKK..........................................................
.............KKKK..........................................................
`.trim().split('\n');
const COLORS = { K: '5;24', W: '5;255', B: '5;31', E: '5;16' };

const FANCY = process.stdout.isTTY === true && process.stdout.hasColors(256);
const paint = (code, text) => (FANCY ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = (text) => paint('1', text);
const dim = (text) => paint('2', text);
const red = (text) => paint('38;5;160', text);
const blue = (text) => paint('38;5;31', text);
const green = (text) => paint('32', text);

function banner() {
  const width = Math.max(...LOGO.map((row) => row.length));
  if (!FANCY || process.stdout.columns < width + 3) return console.log(bold(blue('Captain')) + '\n');
  const fg = (c) => (c === 'T' ? '39' : '38;' + COLORS[c]);
  let out = '\n';
  for (let y = 0; y < LOGO.length; y += 2) {
    out += '  ';
    for (let x = 0; x < width; x++) {
      const [top, bottom] = [LOGO[y], LOGO[y + 1]].map((row) => (row?.[x] ?? '.').replace('.', ''));
      if (!top && !bottom) out += ' ';
      else if (top === bottom) out += paint(fg(top), '█');
      else if (!bottom) out += paint(fg(top), '▀');
      else if (!top) out += paint(fg(bottom), '▄');
      else out += paint(`${fg(top)};48;${COLORS[bottom]}`, '▀');
    }
    out += '\n';
  }
  console.log(out);
}

// Off while the API runs, whose log lines would mix with a spinner.
let spin = FANCY;

/** Runs one step. `work` may report progress, such as a percentage. */
async function step(label, work) {
  if (!spin) { console.log(label + '...'); return work(() => {}); }
  let note = '';
  let frame = 0;
  const draw = () => process.stdout.write(`\r\x1b[K  ${blue('⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[frame++ % 10])} ${label} ${dim(note)}`);
  const timer = setInterval(draw, 80);
  const end = (mark) => { clearInterval(timer); process.stdout.write(`\r\x1b[K  ${mark} ${label}\n`); };
  try {
    const value = await work((text) => { note = text; });
    end(green('✓'));
    return value;
  } catch (err) {
    end(red('✗'));
    throw err;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const current = () => (existsSync(CURRENT) ? readFileSync(CURRENT, 'utf8').trim() : null);

export function isNewer(a, b) {
  if (!b) return true;
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

async function download(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(2 * MINUTE) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Runs a command quietly. Its output is shown only if it fails. */
function run(command, args, cwd, progress = () => {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const collect = (chunk) => {
      output = (output + chunk).slice(-8000);
      const stage = /.*#\d+ \[ *(\d+\/\d+)\]/s.exec(output);
      if (stage) progress(stage[1]);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(command)} failed with code ${code}\n${output.trim()}`))));
  });
}

/** Runs `docker` and returns its output. */
function docker(...args) {
  const result = spawnSync('docker', args, { encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(`docker ${args[0]} failed\n${(result.stderr || result.error?.message || '').trim()}`);
  return result.stdout.trim();
}

function needDocker() {
  const result = spawnSync('docker', ['version', '-f', '{{.Server.Os}}'], { encoding: 'utf8', windowsHide: true });
  if (result.status === 0) {
    if (result.stdout.trim() !== 'linux') throw new Error('Docker runs Windows containers. Switch Docker Desktop to Linux containers and try again.');
    return;
  }
  const again = ' Then run this command again.';
  if (result.error) {
    throw new Error('Captain runs in Docker, which is not installed.\n' + (process.platform === 'linux'
      ? 'Install it from https://docs.docker.com/engine/install/.'
      : 'Install Docker Desktop from https://www.docker.com/products/docker-desktop/ and open it.') + again);
  }
  if (/permission denied/i.test(result.stderr)) throw new Error('Your user may not use Docker. Run: sudo usermod -aG docker $USER\nSign out and in again.' + again);
  if (/WSL/.test(result.stdout + result.stderr)) throw new Error('Docker Desktop is not connected to this WSL system. Turn it on in Docker Desktop, under Settings, Resources, WSL integration.' + again);
  throw new Error('Docker is installed but not running. ' + (process.platform === 'linux' ? 'Start it with: sudo systemctl start docker' : 'Open Docker Desktop and wait until it is ready.') + again);
}

const hasImage = (version) => spawnSync('docker', ['image', 'inspect', `${IMAGE}:${version}`], { stdio: 'ignore', windowsHide: true }).status === 0;
const buildImage = (dir, version) => step('Build the Docker image, which takes a few minutes', (progress) =>
  run('docker', ['build', '--progress=plain', '-t', `${IMAGE}:${version}`, '.'], dir, progress));

/** On Linux the container runs as this user, so that they own the files in out/. */
function userArgs() {
  if (process.platform !== 'linux' || process.getuid() === 0) return [];
  if (docker('info', '-f', '{{.SecurityOptions}}').includes('rootless')) return []; // root in there is this user already
  return ['--user', `${process.getuid()}:${process.getgid()}`, '-e', 'HOME=/tmp'];
}

/** Starts a version on a free port, with no settings or records, and waits for its health check. */
async function smokeTest(version) {
  const id = docker('run', '-d', '--init', ...userArgs(), '-e', 'CAPTAIN_API_HOST=0.0.0.0', '-e', 'CAPTAIN_PUBLISHED_HOST=127.0.0.1',
    '-e', 'CAPTAIN_OUT_DIR=/tmp/out', '-p', '127.0.0.1::8787', `${IMAGE}:${version}`);
  try {
    const url = `http://${docker('port', id, '8787/tcp').split('\n')[0]}/v1/health`;
    for (let tries = 0; ; tries++) {
      try {
        if ((await fetch(url, { signal: AbortSignal.timeout(5000) })).ok) return;
      } catch { /* not up yet */ }
      if (tries >= 60) throw new Error('the new version did not start\n' + spawnSync('docker', ['logs', '--tail', '20', id], { encoding: 'utf8' }).stderr);
      await sleep(1000);
    }
  } finally {
    docker('rm', '-f', id);
  }
}

/** Installs the published version if it is newer. Returns it, or null when up to date. */
async function update() {
  const latest = JSON.parse((await download(SITE + '/release/latest.json')).toString('utf8'));
  if (!VERSION.test(latest.version) || !/^[0-9a-f]{64}$/.test(latest.sha256)) throw new Error('the release manifest is not valid');
  const { version } = latest;
  const before = current();
  if (!isNewer(version, before)) return null;

  needDocker();
  console.log(`Installing Captain ${bold(version)}`);
  mkdirSync(APP, { recursive: true });
  const target = path.join(APP, version);
  const temp = path.join(APP, '.tmp-' + randomBytes(4).toString('hex'));
  mkdirSync(temp);
  try {
    await step('Download Captain', async () => {
      const archive = await download(`${SITE}/release/captain-${version}.tgz`);
      if (createHash('sha256').update(archive).digest('hex') !== latest.sha256) throw new Error('the download is damaged: its sha256 does not match');
      writeFileSync(path.join(temp, 'captain.tgz'), archive);
      // Windows ships its own tar; one from Git would misread drive letters.
      const tar = WIN ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
      await run(tar, ['-xzf', 'captain.tgz'], temp);
      rmSync(path.join(temp, 'captain.tgz'));
    });
    await buildImage(temp, version);
    await step('Check that it starts', () => smokeTest(version));
    if (existsSync(target)) rmSync(target, { recursive: true, force: true }); // left by an interrupted install
    renameSync(temp, target);
  } catch (err) {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    throw err;
  }
  writeFileSync(CURRENT + '.tmp', version + '\n');
  renameSync(CURRENT + '.tmp', CURRENT);
  for (const name of readdirSync(APP)) {
    if (!VERSION.test(name) || name === version || name === before) continue;
    try { rmSync(path.join(APP, name), { recursive: true, force: true }); } catch { /* still in use; the next update retries */ }
    spawnSync('docker', ['image', 'rm', `${IMAGE}:${name}`], { stdio: 'ignore', windowsHide: true });
  }
  return version;
}

/** An address to open from this machine. */
const forUrl = (host) => (host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host);

/** What `.env` sets, with the shell's own variables first. */
function settings() {
  const file = existsSync(ENV_FILE) ? parseEnv(readFileSync(ENV_FILE, 'utf8')) : {};
  const own = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(CAPTAIN_|OPENROUTER_API_KEY$|LIQUID_API_KEY$)/.test(name)));
  const env = { ...file, ...own };
  const host = env.CAPTAIN_API_HOST || '127.0.0.1';
  return { env, host: host === 'localhost' ? '127.0.0.1' : host, port: env.CAPTAIN_API_PORT || '8787', viewer: env.CAPTAIN_NOVNC_PORT || '6080' };
}

/** `docker run` arguments shared by the API and the password tool. */
function containerArgs() {
  mkdirSync(OUT, { recursive: true });
  return ['--rm', '--init', ...userArgs(), '-v', `${OUT}:/app/out`];
}

/** An update from a version before 0.3.0 left the package without its image. */
async function ready() {
  if (!current()) throw new Error('Captain is not installed; run the installer first');
  needDocker();
  if (!hasImage(current())) await buildImage(path.join(APP, current()), current());
}

/** Prints a new random sign-in for the panel. With `--if-missing`, only if there is none yet. */
async function newPassword(...args) {
  await ready();
  const { host, port } = settings();
  const result = { stdout: docker('run', ...containerArgs(), '--entrypoint', 'node', `${IMAGE}:${current()}`, 'dist/apps/cli/password.js', ...args) };
  const { username, password } = JSON.parse(result.stdout);
  if (!password) return;
  console.log(bold('Your panel sign-in') + dim('  shown only this once'));
  console.log(`  Address   ${bold(`http://${forUrl(host)}:${port}/panel/`)}`);
  console.log(`  Username  ${bold(username)}`);
  console.log(`  Password  ${bold(blue(password))}`);
  console.log(dim('  Change it on the Account page, or run: captain password') + '\n');
}

async function install() {
  banner();
  needDocker();
  mkdirSync(HOME, { recursive: true });
  if (!existsSync(ENV_FILE)) writeFileSync(ENV_FILE, ENV_TEMPLATE, { mode: 0o600 });
  const version = await update();
  console.log(`\n${green(bold(version ? `Captain ${version} is installed.` : `Captain ${current()} is already up to date.`))}\n`);
  await newPassword('--if-missing');
  console.log(`  ${blue('1.')} Open a new terminal and run: ${bold('captain start')}`);
  console.log(`  ${blue('2.')} Open the panel in your browser and sign in`);
  console.log(`  ${blue('3.')} Add your model key on the Models page`);
  console.log(dim('\nUpdates install automatically while Captain runs. To stop that: captain autoupdate off'));
  console.log(dim('Docs: https://captain.udp.re'));
}

async function start() {
  if (!current()) throw new Error('Captain is not installed; run the installer first');
  needDocker();
  if (docker('ps', '-q', '-f', `name=^${CONTAINER}$`)) throw new Error('Captain is already running. To stop it, run: docker stop ' + CONTAINER);
  const auto = () => !existsSync(NO_AUTO);
  const tryUpdate = () => update().catch((err) => (console.error('Update skipped:', err.message), null));
  if (auto()) await tryUpdate();
  await ready();
  spin = false;

  const { env, host, port, viewer } = settings();
  // The API's own address is fixed inside the container; these say where Docker publishes it.
  Object.assign(env, { CAPTAIN_API_HOST: '0.0.0.0', CAPTAIN_API_PORT: '8787', CAPTAIN_PUBLISHED_HOST: host, CAPTAIN_PUBLISHED_PORT: port, CAPTAIN_NOVNC_PORT: '6080' });
  // These name folders and tools of this machine, which the container does not have.
  for (const name of ['CAPTAIN_HOME', 'CAPTAIN_SITE', 'CAPTAIN_OUT_DIR', 'CAPTAIN_SETTINGS_FILE', 'CAPTAIN_HEADLESS', 'CAPTAIN_BROWSER_ARGS']) delete env[name];
  // Its own network, so that no other container can reach an API that asks for no key.
  if (!docker('network', 'ls', '-q', '-f', `name=^${CONTAINER}$`)) docker('network', 'create', CONTAINER);

  let child;
  let stopping = false;
  let restarting = false;
  const launch = () => {
    spawnSync('docker', ['rm', '-f', CONTAINER], { stdio: 'ignore', windowsHide: true }); // left by a crash
    const bind = host.includes(':') ? `[${host}]` : host;
    // `-e NAME` takes the value from the environment, so no key shows in the list of processes.
    const args = ['run', ...containerArgs(), '--name', CONTAINER, '--network', CONTAINER, '--add-host', 'host.docker.internal:host-gateway', '--shm-size', '2g',
      '-p', `${bind}:${port}:8787`, ...(env.CAPTAIN_NOVNC === '0' ? [] : ['-p', `127.0.0.1:${viewer}:6080`]),
      ...Object.keys(env).flatMap((name) => ['-e', name]), `${IMAGE}:${current()}`];
    const proc = spawn('docker', args, { env: { ...process.env, ...env }, stdio: 'inherit' });
    child = proc;
    proc.on('error', (err) => { console.error(err.message); process.exit(1); });
    proc.on('exit', (code) => {
      if (restarting && !stopping) { restarting = false; launch(); } else process.exit(code ?? 0);
    });
  };
  // Ctrl+C already reaches Docker through the terminal, and Docker passes it on; SIGTERM does not.
  process.on('SIGINT', () => { stopping = true; });
  process.on('SIGTERM', () => { stopping = true; child.kill('SIGTERM'); });
  launch();

  const health = `http://${forUrl(host)}:${port}/v1/health`;
  const idle = async () => {
    try {
      const { queue } = await (await fetch(health, { signal: AbortSignal.timeout(5000) })).json();
      return queue.browser + queue.analyze === 0;
    } catch { return false; }
  };
  for (;;) {
    await sleep(6 * 60 * MINUTE);
    if (!auto() || !(await tryUpdate())) continue;
    console.log('Update ready. Captain restarts once it has been idle for 10 minutes.');
    for (let quiet = 0; quiet < IDLE_CHECKS; ) { await sleep(MINUTE); quiet = (await idle()) ? quiet + 1 : 0; }
    restarting = true;
    docker('stop', '-t', '30', CONTAINER);
  }
}

function usage() {
  console.log(`usage: captain <command>

  start              run the API in Docker, with settings from ${ENV_FILE}
  password           set a new random panel password
  update             install the latest version
  autoupdate on|off  install updates automatically (${existsSync(NO_AUTO) ? 'off' : 'on'})
  version            print the installed version`);
}

async function main([command, arg]) {
  if (command === 'install') await install();
  else if (command === 'start') await start();
  else if (command === 'password') await newPassword();
  else if (command === 'update') {
    const version = await update();
    console.log(version ? `Updated to ${version}. Restart Captain if it is running.` : `Captain ${current()} is up to date.`);
  } else if (command === 'autoupdate' && (arg === 'on' || arg === 'off')) {
    if (arg === 'on') rmSync(NO_AUTO, { force: true });
    else writeFileSync(NO_AUTO, '');
    console.log('Automatic updates are ' + arg + '.');
  } else if (command === 'version') console.log(current() ?? 'not installed');
  else { usage(); if (command && !['help', '--help', '-h'].includes(command)) process.exitCode = 1; }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(red('error: ') + err.message);
  process.exit(1);
});
