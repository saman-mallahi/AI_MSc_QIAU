#!/usr/bin/env node
// Full deploy to Cloudflare Workers with switchable storage: KV | R2 | Google Drive
//   node scripts/deploy.mjs [--storage kv|r2|gdrive] [--password] [--reauth] [--github] [--name worker-name]
//   --github-only   create the GitHub repository without deploying
// (normally started from the admin panel: ./deploy.sh or deploy.bat)
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { gdriveAuth } from './gdrive-auth.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(ROOT);
const PROJECT = 'AI_MSc_QIAU';
const STORES = { kv: 'Cloudflare KV (free, no card needed, files up to 25MB)', r2: 'Cloudflare R2 (larger files; needs activation/a card)', gdrive: 'Google Drive (a real folder in your Drive, up to 40MB per file)' };

/* ---------- args ---------- */
const argv = process.argv.slice(2), noFlags = argv.length === 0, args = { storage: '', password: false, reauth: false, github: false, githubOnly: false, name: '', extras: false };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--storage') args.storage = argv[++i]; else if (a === '--password') args.password = true; else if (a === '--reauth') args.reauth = true;
  else if (a === '--extras') args.extras = true; else if (a === '--github') args.github = true; else if (a === '--github-only') args.githubOnly = true; else if (a === '--name') args.name = argv[++i];
  else if (a === '-h' || a === '--help') { console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 4).join('\n').replace(/^\/\/ ?/gm, '')); process.exit(0); }
  else { console.error('Unknown option: ' + a); process.exit(1); }
}
if (args.storage && !STORES[args.storage]) { console.error('--storage must be one of: kv, r2, gdrive'); process.exit(1); }

/* ---------- helpers ---------- */
const say = m => console.log('\n\x1b[1;34m==> ' + m + '\x1b[0m');
const die = m => { console.error('\x1b[1;31mError: ' + m + '\x1b[0m'); process.exit(1); };
const STATE = '.deploy.json';
const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
const saveState = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 2));

// Wrangler is installed once into ./node_modules and then run directly with node:
// no repeated npx downloads, no shell (fast, and no Windows deprecation warnings).
let WRANGLER = '';
// Termux/Android has no workerd binary, and wrangler loads it at startup even though
// "deploy" never runs it. If the module fails to load, replace it with a harmless stub.
function patchWorkerd() {
  const main = path.join(ROOT, 'node_modules', 'workerd', 'lib', 'main.js');
  if (!fs.existsSync(main)) return;
  const ok = spawnSync(process.execPath, ['-e', "require(process.argv[1])", main], { stdio: 'ignore' });
  if (ok.status === 0) return;
  const orig = path.join(path.dirname(main), 'main.orig.js');
  if (!fs.existsSync(orig)) fs.copyFileSync(main, orig);
  fs.writeFileSync(main, "let o = {}; try { o = require('./main.orig.js'); } catch (e) {}\nmodule.exports = Object.assign({ default: '/nonexistent/workerd', version: '0.0.0', compatibilityDate: '2025-01-01' }, o);\n");
  console.log('Note: workerd is not supported on this platform; using a stub (fine for deploying).');
}
async function ensureWrangler() {
  const pkgFile = path.join(ROOT, 'node_modules', 'wrangler', 'package.json');
  if (!fs.existsSync(pkgFile)) {
    say('Installing Wrangler (one time only). This can take 3-10 minutes on a slow disk or network.');
    console.log('The lines "npm http fetch" are normal. After them npm unpacks files silently - it is NOT stuck.');
    console.log('A progress line is printed every 15 seconds. Do not close this window.');
    const t0 = Date.now();
    const code = await new Promise(res => {
      const p = spawn('npm install --no-audit --no-fund --no-bin-links --ignore-scripts --loglevel=warn', { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'], shell: true });
      const hb = setInterval(() => {
        let n = 0; try { n = fs.readdirSync(path.join(ROOT, 'node_modules')).length; } catch (e) {}
        console.log('  ... still installing, ' + Math.round((Date.now() - t0) / 1000) + 's elapsed (' + n + ' packages unpacked so far)');
      }, 15000);
      p.on('close', c => { clearInterval(hb); res(c); });
      p.on('error', () => { clearInterval(hb); res(1); });
    });
    if (code !== 0 || !fs.existsSync(pkgFile)) die('npm install failed. Check your internet connection, delete the node_modules folder, and run the deployer again.');
    say('Wrangler installed in ' + Math.round((Date.now() - t0) / 1000) + 's.');
  }
  patchWorkerd();
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  WRANGLER = path.join(path.dirname(pkgFile), typeof pkg.bin === 'string' ? pkg.bin : pkg.bin.wrangler);
}
function run(a, o = {}) {
  return new Promise(res => {
    const p = spawn(process.execPath, [WRANGLER, ...a], { cwd: o.cwd || ROOT, stdio: ['inherit', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; if (!o.quiet) process.stdout.write(d); });
    p.stderr.on('data', d => { err += d; if (!o.quiet) process.stderr.write(d); });
    p.on('error', e => res({ code: 1, out, err: String(e) }));
    p.on('close', code => res({ code, out, err }));
  });
}
const jsonFrom = t => { const i = t.indexOf('['); if (i < 0) return null; try { return JSON.parse(t.slice(i)); } catch (e) { return null; } };

// Input helpers: visible answers use readline; passwords are read in raw mode and echoed as '*'.
let it;
if (!process.stdin.isTTY) it = readline.createInterface({ input: process.stdin, terminal: false })[Symbol.asyncIterator]();
function readHidden() {
  return new Promise(res => {
    const si = process.stdin; let buf = '';
    si.setRawMode(true); si.resume(); si.setEncoding('utf8');
    const on = d => {
      for (const ch of d) {
        if (ch === '\r' || ch === '\n') { si.off('data', on); si.setRawMode(false); si.pause(); process.stdout.write('\n'); return res(buf); }
        if (ch === '\x03') { process.stdout.write('\n'); process.exit(130); }
        if (ch === '\x7f' || ch === '\b') { if (buf.length) { buf = buf.slice(0, -1); process.stdout.write('\b \b'); } }
        else if (ch >= ' ') { buf += ch; process.stdout.write('*'); }
      }
    };
    si.on('data', on);
  });
}
async function ask(q, def = '', hidden = false) {
  const prompt = q + (def ? ` [${def}]` : '') + ': ';
  let line;
  if (process.stdin.isTTY) {
    if (hidden) { process.stdout.write(prompt); line = await readHidden(); }
    else { const r = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true }); line = await new Promise(ok => r.question(prompt, ok)); r.close(); }
  } else { process.stdout.write(prompt); const r = await it.next(); if (r.done && !def) die('Missing input for: ' + q); line = r.done ? '' : r.value; process.stdout.write('\n'); }
  return line.trim() || def;
}

/* ---------- GitHub ---------- */
async function githubStep() {
  const sh = (c, a, o = {}) => spawnSync(c, a, { stdio: 'inherit', ...o });
  if (sh('gh', ['--version'], { stdio: 'ignore' }).status !== 0) die('GitHub CLI is not installed: https://cli.github.com');
  if (sh('gh', ['auth', 'status'], { stdio: 'ignore' }).status !== 0) sh('gh', ['auth', 'login']);
  if (!fs.existsSync('.git')) sh('git', ['init', '-b', 'main']);
  sh('git', ['add', '-A']); sh('git', ['commit', '-m', 'Initial commit'], { stdio: 'ignore' });
  const pub = /^y/i.test(process.env.GH_PUBLIC || await ask('Make the repository public? (y/N)', 'N'));
  const r = sh('gh', ['repo', 'create', process.env.GH_REPO || await ask('Repository name', PROJECT), pub ? '--public' : '--private', '--source=.', '--remote=origin', '--push']);
  if (r.status !== 0) die('GitHub repository creation failed (it may already exist).');
}

/* ---------- optional features: e-mail verification and per-user Google Drive ---------- */
// returns { USER_GDRIVE_CLIENT_ID, USER_GDRIVE_CLIENT_SECRET, BREVO_API_KEY, MAIL_FROM } (only what the person chose to set)
async function askExtras(redirectHint) {
  const out = {}, E = process.env;
  if (E.USER_GDRIVE_CLIENT_ID && E.USER_GDRIVE_CLIENT_SECRET) Object.assign(out, { USER_GDRIVE_CLIENT_ID: E.USER_GDRIVE_CLIENT_ID, USER_GDRIVE_CLIENT_SECRET: E.USER_GDRIVE_CLIENT_SECRET });
  else if (process.stdin.isTTY && /^y/i.test(await ask('\nLet every user connect their OWN Google Drive? (y/N)', 'N'))) {
    console.log(`
In the same Google project as before create a SECOND OAuth client:
  APIs & Services -> Credentials -> Create credentials -> OAuth client ID -> type "Web application"
  Authorized redirect URI:  ${redirectHint}
  (and publish the OAuth consent screen: "Publish app")
`);
    const id = await ask('Web client ID'), sec = id && await ask('Web client secret', '', true);
    if (id && sec) Object.assign(out, { USER_GDRIVE_CLIENT_ID: id, USER_GDRIVE_CLIENT_SECRET: sec });
  }
  if (E.BREVO_API_KEY && E.MAIL_FROM) Object.assign(out, { BREVO_API_KEY: E.BREVO_API_KEY, MAIL_FROM: E.MAIL_FROM });
  else if (process.stdin.isTTY && /^y/i.test(await ask('\nVerify sign-ups by e-mail (6-digit code) and allow password reset by e-mail? (y/N)', 'N'))) {
    console.log(`
E-mail uses Brevo (free: 300 e-mails/day, no domain needed):
  1) https://app.brevo.com -> create a free account
  2) Senders, Domains & Dedicated IPs -> Senders -> add your e-mail address and click the confirmation link
  3) SMTP & API -> API keys -> Generate a new API key
`);
    const k = await ask('Brevo API key', '', true), f = k && await ask('Sender e-mail (the one you confirmed)');
    if (k && f) Object.assign(out, { BREVO_API_KEY: k, MAIL_FROM: f });
  }
  return out;
}

/* ---------- local mode ---------- */
async function runLocal(server = false) {
  console.log(server ? '\nServer mode: runs on this machine and listens on all network interfaces (use it on a VPS or any always-on computer).' : '\nRun on this computer. ');
  console.log('Where should files and notes be stored?');
  console.log('  1) A folder on this machine (real folders; users get their own sub-folders)');
  console.log('  2) Google Drive directly (needs the one-time Google setup)');
  const c = await ask('Choose', '1'), a = ['scripts/serve.mjs'];
  if (c === '1') { const d = await ask('Folder', 'assets'); a.push('--dir', d); }
  else if (c === '2') {
    const v = fs.existsSync('.dev.vars') ? fs.readFileSync('.dev.vars', 'utf8') : '';
    if (!/GDRIVE_REFRESH_TOKEN=\S/.test(v)) {
      console.log('\nGoogle Drive setup (one time, free): console.cloud.google.com -> new project -> enable Google Drive API -> OAuth consent screen (External, then Publish app) -> Credentials -> OAuth client ID -> Desktop app.\n');
      const r = spawnSync(process.execPath, ['scripts/serve.mjs', '--gdrive-login'], { stdio: 'inherit' }); if (r.status !== 0) die('Google sign-in failed.');
    }
    a.push('--storage', 'gdrive');
  } else die('Invalid choice.');
  const port = await ask('Port', '8787'); a.push('--port', port);
  if (server) a.push('--host', '0.0.0.0');
  let v = fs.existsSync('.dev.vars') ? fs.readFileSync('.dev.vars', 'utf8').split('\n').filter(l => l.trim()) : [];
  const set = (k, val) => { v = v.filter(l => !l.startsWith(k + '=')); v.push(k + '=' + val); };
  const hasPw = v.some(l => l.startsWith('APP_PASSWORD='));
  // accounts: an admin password turns on the login page (admin + user accounts, sign-up, admin panel at /admin)
  let accounts = server || /^y/i.test(await ask('Enable accounts (login page with admin + user accounts)? (Y/n)', 'Y'));
  if (accounts && hasPw && /^y/i.test(await ask('An admin password already exists. Keep it? (Y/n)', 'Y'))) { /* keep */ }
  else if (accounts) {
    let pw = ''; while (pw.length < 8) { pw = await ask('Admin password (login username: admin, at least 8 characters)', '', true); }
    set('APP_PASSWORD', pw); set('SESSION_SECRET', crypto.randomBytes(32).toString('hex'));
  } else { v = v.filter(l => !/^(APP_PASSWORD|SESSION_SECRET)=/.test(l)); }
  if (accounts) {
    const x = await askExtras(`http://localhost:${port}/oauth/google/callback  (or https://YOUR-DOMAIN/oauth/google/callback on a server)`);
    for (const [k, val] of Object.entries(x)) set(k, val);
  }
  fs.writeFileSync('.dev.vars', v.join('\n') + '\n', { mode: 0o600 });
  if (server && /^y/i.test(await ask('Keep it running in the background after you close this window? (y/N)', 'N'))) {
    const log = fs.openSync('server.log', 'a'), p = spawn(process.execPath, a, { detached: true, stdio: ['ignore', log, log] }); p.unref();
    say('Running in the background (log: server.log). Stop it with:  pkill -f scripts/serve.mjs');
    console.log('For HTTPS and a domain put Caddy or nginx in front (reverse proxy to port ' + port + '). Open the firewall port if needed.'); process.exit(0);
  }
  say('Starting the server (stop with Ctrl+C)');
  const p = spawn(process.execPath, a, { stdio: 'inherit' }); p.on('close', code => process.exit(code || 0));
}

/* ---------- main ---------- */
(async () => {
  const [maj] = process.versions.node.split('.').map(Number); if (maj < 18) die('Node.js 18 or newer is required.');
  let local = null, choose = false;
  if (noFlags && process.stdin.isTTY) {
    const cur = state.name ? `  (cloud: worker "${state.name}", storage ${state.storage || '?'})` : '';
    console.log(`\n${PROJECT} deployer${cur}\n\nWhere should the app run?`);
    console.log('  1) Cloud   - Cloudflare Workers (free)' + (state.name ? '  [update]' : '   <- first time'));
    console.log('  2) This computer / Termux (local)');
    console.log('  3) Server  - a VPS or any always-on machine, reachable from the internet');
    console.log('  4) More: change storage, admin password, e-mail / user Google Drive, Google sign-in, GitHub');
    console.log('  0) Exit');
    let c = await ask('Choose', '1');
    if (c === '4') {
      console.log('\n  1) Cloud: change storage (KV / R2 / Google Drive) and redeploy - files are moved automatically');
      console.log('  2) Cloud: change the admin password');
      console.log('  3) Cloud: set e-mail verification / per-user Google Drive');
      console.log('  4) Sign in to Google Drive again (cloud)');
      console.log('  5) Create a GitHub repository and push');
      c = 'm' + await ask('Choose', '1');
    }
    if (c === '0') process.exit(0);
    else if (c === '2') local = { server: false };
    else if (c === '3') local = { server: true };
    else if (c === 'm1') choose = true;
    else if (c === 'm2') args.password = true;
    else if (c === 'm3') args.extras = true;
    else if (c === 'm4') { args.reauth = true; args.storage = 'gdrive'; }
    else if (c === 'm5') args.github = true;
    else if (c !== '1') die('Invalid choice.');
  }
  if (local) return runLocal(local.server);
  if (args.githubOnly) { await githubStep(); say('Done'); process.exit(0); }
  say(`Deploying ${PROJECT} to Cloudflare`);
  await ensureWrangler();

  // 1) Login
  if (!process.env.CLOUDFLARE_API_TOKEN) {
    console.log('Checking Cloudflare login...');
    const w = await run(['whoami'], { quiet: true });
    if (w.code !== 0 || /not authenticated/i.test(w.out + w.err)) { console.log('A browser window will open; sign in to Cloudflare and approve access.'); const l = await run(['login']); if (l.code !== 0) die('Login failed.'); }
  }

  // 2) Name and storage
  const name = state.name || args.name || process.env.APP_NAME || await ask('Worker name (URL: <name>.<account>.workers.dev)', 'ai-msc-qiau');
  if (!/^[a-z0-9-]+$/.test(name)) die('Worker name may contain only lowercase English letters, digits and -.');
  state.name = name;
  let storage = args.storage || (choose ? '' : state.storage);
  if (!storage) {
    console.log('\nChoose where files and notes are stored' + (state.storage ? ' (currently: ' + state.storage + ')' : '') + ':');
    console.log('  1) ' + STORES.kv + '   <- recommended'); console.log('  2) ' + STORES.r2); console.log('  3) ' + STORES.gdrive);
    storage = { '1': 'kv', '2': 'r2', '3': 'gdrive' }[await ask('Number', { kv: '1', r2: '2', gdrive: '3' }[state.storage] || '1')] || die('Invalid choice.');
  }
  const switched = state.storage && state.storage !== storage;
  state.storage = storage;
  say('Storage: ' + STORES[storage] + (switched ? '  (switched; files are copied automatically the first time you open the site)' : ''));

  const secrets = {};
  if (storage === 'kv' && !state.kvId) {
    const ns = name + '-data', tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kv-'));
    console.log('Preparing the KV namespace...');
    const find = async () => { const r = await run(['kv', 'namespace', 'list'], { cwd: tmp, quiet: true }); return (jsonFrom(r.out) || []).find(x => x.title.includes(ns))?.id; };
    let id = await find();
    if (!id) { const c = await run(['kv', 'namespace', 'create', ns], { cwd: tmp }); id = await find(); if (!id) die('Creating the KV namespace failed; check the output above. ' + (c.err || '')); }
    fs.rmSync(tmp, { recursive: true, force: true }); state.kvId = id;
  }
  if (storage === 'r2' && !state.bucket) {
    const b = process.env.BUCKET_NAME || await ask('R2 bucket name', name + '-data');
    if (!/^[a-z0-9-]{3,63}$/.test(b)) die('Bucket name: 3 to 63 lowercase letters/digits/-');
    const l = await run(['r2', 'bucket', 'list'], { quiet: true });
    if (!new RegExp('(^|\\s)' + b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(\\s|$)', 'm').test(l.out)) {
      const c = await run(['r2', 'bucket', 'create', b]); if (c.code !== 0) die('Creating the bucket failed (R2 needs activation/a card). Use --storage kv or gdrive instead.');
    }
    state.bucket = b;
  }
  let have = [];
  console.log('Checking existing secrets...');
  if (storage === 'gdrive' || !args.password) { const s = await run(['secret', 'list', '--format', 'json'], { quiet: true }); have = (jsonFrom(s.out) || []).map(x => x.name); }
  if (storage === 'gdrive' && (args.reauth || !have.includes('GDRIVE_REFRESH_TOKEN'))) {
    let id = process.env.GDRIVE_CLIENT_ID, sec = process.env.GDRIVE_CLIENT_SECRET, rt = process.env.GDRIVE_REFRESH_TOKEN;
    if (!rt) {
      console.log(`
Google Drive setup (one time, free):
  1) https://console.cloud.google.com -> create a new project
  2) APIs & Services -> Library -> enable "Google Drive API"
  3) OAuth consent screen: type External, your app name and email; at the end click "Publish app"
     (Important: if it stays in Testing mode the token expires after 7 days. The scope used is drive.file,
      which needs no Google verification.)
  4) Credentials -> Create credentials -> OAuth client ID -> type "Desktop app" -> copy the Client ID and Secret
`);
      id = id || await ask('Client ID'); sec = sec || await ask('Client Secret', '', true);
      if (!id || !sec) die('Client ID/Secret are required.');
      try { rt = await gdriveAuth(id, sec); } catch (e) { die(e.message); }
    }
    Object.assign(secrets, { GDRIVE_CLIENT_ID: id, GDRIVE_CLIENT_SECRET: sec || process.env.GDRIVE_CLIENT_SECRET || '', GDRIVE_REFRESH_TOKEN: rt });
  }

  // 3) wrangler.toml
  let toml = `# Generated by scripts/deploy.mjs.\nname = "${name}"\nmain = "src/worker.js"\ncompatibility_date = "2025-01-01"\n\n[assets]\ndirectory = "./public"\nbinding = "ASSETS"\nrun_worker_first = true\n\n[vars]\nSTORAGE = "${storage}"\n`;
  if (state.kvId) toml += `\n[[kv_namespaces]]\nbinding = "KV"\nid = "${state.kvId}"\n`;
  toml += `\n[ai]\nbinding = "AI"\n`; // optional assistant (Workers AI, free daily allowance); unused if the account has no access
  if (state.bucket) toml += `\n[[r2_buckets]]\nbinding = "DATA"\nbucket_name = "${state.bucket}"\n`;
  fs.writeFileSync('wrangler.toml', toml); saveState();

  // 4) Deploy
  say('Deploying the Worker');
  const d = await run(['deploy']); if (d.code !== 0) die('Deploy failed.');
  const url = (d.out.match(/https:\/\/[a-zA-Z0-9.-]+\.workers\.dev/) || [])[0];
  if (url) { state.url = url; saveState(); }

  // 5) Password (first time only, or with --password)
  if (args.password || !have.includes('APP_PASSWORD')) {
    let pw = process.env.APP_PASSWORD;
    while (!pw) { const a = await ask('Admin password (login username: admin, at least 8 characters)', '', true), b = await ask('Repeat password', '', true); if (a === b && a.length >= 8) pw = a; else console.log('Passwords differ or are too short; try again.'); }
    secrets.APP_PASSWORD = pw; secrets.PW_EPOCH = String(Date.now()); secrets.SESSION_SECRET = crypto.randomBytes(32).toString('hex');
  }
  // optional: let every user connect their own Google Drive (OAuth "Web application" client)
  if (args.extras || !state.extrasAsked || process.env.USER_GDRIVE_CLIENT_ID || process.env.BREVO_API_KEY) {
    Object.assign(secrets, await askExtras(`https://${name}.<your-account>.workers.dev/oauth/google/callback  (the exact address is printed after deploy)`));
    if (process.stdin.isTTY) { state.extrasAsked = true; saveState(); }
  }
  if (Object.keys(secrets).length) {
    say('Saving secrets to Cloudflare: ' + Object.keys(secrets).join(', '));
    fs.writeFileSync('.secrets.json', JSON.stringify(secrets), { mode: 0o600 });
    try { const s = await run(['secret', 'bulk', '.secrets.json']); if (s.code !== 0) die('Saving secrets failed.'); } finally { fs.rmSync('.secrets.json', { force: true }); }
  }
  say('Done');
  if (switched) console.log('\nOpen the site once: files from the previous storage are copied automatically (nothing is deleted from the old one).');
  const site = url || `https://${name}.<your-account>.workers.dev`;
  console.log('URL: ' + site + '\nActive storage: ' + STORES[storage] + '\nAdmin login: username "admin" + the admin password. User management: ' + site + '/admin');
  if (secrets.USER_GDRIVE_CLIENT_ID) console.log('Register this redirect URI in the Google Web client: ' + site + '/oauth/google/callback');
  if (secrets.BREVO_API_KEY) console.log('E-mail verification is ON (sender: ' + secrets.MAIL_FROM + ').');

  if (args.github) await githubStep();
  process.exit(0);
})().catch(e => die(e.stack || e.message));
