#!/usr/bin/env node
// Admin panel: a small local web UI for deploying and managing AI_MSc_QIAU.
//   node scripts/admin.mjs [--port 8780] [--no-open]
// It listens on 127.0.0.1 only and every request needs a random token printed at start-up.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(ROOT);
const argv = process.argv.slice(2), opt = { port: 8780, open: true };
for (let i = 0; i < argv.length; i++) { if (argv[i] === '--port') opt.port = +argv[++i]; else if (argv[i] === '--no-open') opt.open = false; }
const TOKEN = crypto.randomBytes(4).toString('hex'); // short on purpose: you can type it when the long link is cut off (Termux). 5 wrong tries lock the panel.
let BAD = 0;
const readState = () => { try { return JSON.parse(fs.readFileSync('.deploy.json', 'utf8')); } catch (e) { return {}; } };

/* ---------- jobs (deploy etc.) and the local server ---------- */
const LOG = []; let job = null, local = null;
const push = (t, k = 'out') => { for (const l of String(t).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split(/\r?\n/)) if (l.trim()) LOG.push({ k, t: l }); if (LOG.length > 3000) LOG.splice(0, 500); };
function runJob(title, script, args, env = {}, stdinLines = []) {
  if (job && !job.done) return { error: 'busy' };
  LOG.push({ k: 'head', t: '▶ ' + title });
  const p = spawn(process.execPath, [script, ...args], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  job = { title, done: false, code: null };
  p.stdout.on('data', d => push(d)); p.stderr.on('data', d => push(d, 'err'));
  p.on('error', e => { push(String(e), 'err'); job.done = true; job.code = 1; });
  p.on('close', c => { job.done = true; job.code = c; LOG.push({ k: c ? 'err' : 'ok', t: c ? '✖ failed (exit ' + c + ')' : '✔ finished' }); });
  for (const l of stdinLines) p.stdin.write(l + '\n'); p.stdin.end();
  return { ok: true };
}
function writeDevVars(patch) {
  let v = fs.existsSync('.dev.vars') ? fs.readFileSync('.dev.vars', 'utf8').split('\n').filter(l => l.trim()) : [];
  for (const [k, val] of Object.entries(patch)) { v = v.filter(l => !l.startsWith(k + '=')); if (val) v.push(k + '=' + val); }
  fs.writeFileSync('.dev.vars', v.join('\n') + '\n', { mode: 0o600 });
}
// Passwords typed in this panel are remembered in a local file (never uploaded, gitignored) so you can view them later.
// Passwords changed inside the site (Profile page) or set outside this panel cannot be recovered: Cloudflare secrets are write-only.
const PWFILE = path.join(ROOT, '.panel-pw.json');
const pwRead = () => { try { return JSON.parse(fs.readFileSync(PWFILE, 'utf8')); } catch (e) { return {}; } };
const pwSave = (k, v) => { const o = pwRead(); o[k] = { value: v, at: new Date().toISOString() }; fs.writeFileSync(PWFILE, JSON.stringify(o, null, 1), { mode: 0o600 }); };
function startLocal(p) {
  if (local) return { error: 'already running' };
  const a = ['scripts/serve.mjs', '--port', String(p.port || 8787)];
  if (p.storage === 'gdrive') a.push('--storage', 'gdrive'); else a.push('--dir', p.dir || 'assets');
  if (p.password) { if (String(p.password).length < 8) return { error: 'Password must be at least 8 characters.' }; writeDevVars({ APP_PASSWORD: p.password, SESSION_SECRET: crypto.randomBytes(32).toString('hex') }); pwSave('local', p.password); }
  else if (p.password === '') writeDevVars({ APP_PASSWORD: '', SESSION_SECRET: '' });
  LOG.push({ k: 'head', t: '▶ Local server' });
  const c = spawn(process.execPath, a, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  local = { port: p.port || 8787, pid: c.pid, child: c };
  c.stdout.on('data', d => push(d)); c.stderr.on('data', d => push(d, 'err'));
  c.on('close', () => { local = null; LOG.push({ k: 'out', t: 'Local server stopped.' }); });
  return { ok: true };
}
process.on('exit', () => { try { local && local.child.kill(); } catch (e) { } });
process.on('SIGINT', () => process.exit(0));

/* ---------- actions ---------- */
function act(a, p) {
  const st = readState(), name = p.name || st.name || '';
  const env = {};
  if (p.password) env.APP_PASSWORD = p.password;
  if (p.bucket) env.BUCKET_NAME = p.bucket;
  if (p.gid) env.GDRIVE_CLIENT_ID = p.gid; if (p.gsec) env.GDRIVE_CLIENT_SECRET = p.gsec;
  if (p.ugid && p.ugsec) { env.USER_GDRIVE_CLIENT_ID = p.ugid; env.USER_GDRIVE_CLIENT_SECRET = p.ugsec; }
  if (p.bkey && p.bfrom) { env.BREVO_API_KEY = p.bkey; env.MAIL_FROM = p.bfrom; }
  if (p.name && !st.name) { if (!/^[a-z0-9-]+$/.test(p.name)) return { error: 'Worker name: lowercase letters, digits and - only.' }; }
  if (p.password && String(p.password).length < 8) return { error: 'Password must be at least 8 characters.' };
  const a0 = ['scripts/deploy.mjs'], base = []; if (name) base.push('--name', name);
  if ((a === 'deploy' || a === 'password') && p.password) pwSave('worker', p.password);
  if (a === 'deploy') {
    if (!st.name && !p.password) return { error: 'The first deploy needs an app password.' };
    const args = [...base]; if (p.storage) args.push('--storage', p.storage);
    if (p.storage === 'gdrive' && !p.gid && !st.storage) return { error: 'Google Drive needs Client ID and Secret.' };
    return runJob(st.name ? 'Deploy / update' : 'First deploy', ...a0.concat([[...args], env]));
  }
  if (a === 'password') { if (!p.password) return { error: 'Enter a new password.' }; return runJob('Change password', 'scripts/deploy.mjs', [...base, '--password'], env); }
  if (a === 'reauth') { if (!(p.gid && p.gsec)) return { error: 'Client ID and Secret are required.' }; return runJob('Google Drive sign-in', 'scripts/deploy.mjs', [...base, '--storage', 'gdrive', '--reauth'], env); }
  if (a === 'github') return runJob('GitHub repository', 'scripts/deploy.mjs', ['--github-only'], { GH_PUBLIC: p.public ? 'y' : 'n', GH_REPO: p.repo || 'AI_MSc_QIAU' });
  if (a === 'gdrive-local') { if (!(p.gid && p.gsec)) return { error: 'Client ID and Secret are required.' }; writeDevVars({ GDRIVE_CLIENT_ID: p.gid, GDRIVE_CLIENT_SECRET: p.gsec }); return runJob('Google Drive sign-in (local)', 'scripts/serve.mjs', ['--gdrive-login'], {}, []); }
  if (a === 'local-start') return startLocal(p);
  if (a === 'local-stop') { if (local) local.child.kill(); return { ok: true }; }
  if (a === 'clear') { LOG.length = 0; return { ok: true }; }
  return { error: 'unknown action' };
}

/* ---------- http ---------- */
const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
http.createServer((req, res) => {
  const host = (req.headers.host || '').split(':')[0]; if (host !== '127.0.0.1' && host !== 'localhost') return send(res, 403, 'forbidden', 'text/plain');
  const u = new URL(req.url, 'http://x'), cookieTok = (req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith('at='))?.slice(3);
  if (BAD >= 5) return send(res, 429, 'Too many wrong codes. Stop the panel (Ctrl+C) and start it again.', 'text/plain');
  if (u.pathname === '/' && u.searchParams.get('t') && u.searchParams.get('t') !== TOKEN) BAD++;
  if (u.pathname === '/' && u.searchParams.get('t') === TOKEN) { res.writeHead(303, { Location: '/', 'Set-Cookie': `at=${TOKEN}; Path=/; HttpOnly; SameSite=Strict` }); return res.end(); }
  if (cookieTok !== TOKEN) return send(res, 401, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Admin panel</title><body style="font:16px system-ui;max-width:420px;margin:12vh auto;padding:16px;text-align:center"><h2>AI_MSc_QIAU admin panel</h2><p>Type the code printed in the terminal<br><span dir="rtl">کدی را که در ترمینال چاپ شده وارد کنید</span></p><form method="get" action="/"><input name="t" autofocus autocomplete="off" autocapitalize="off" inputmode="text" maxlength="8" style="font:24px monospace;letter-spacing:4px;text-align:center;width:11em;padding:8px"> <button style="font-size:18px;padding:8px 16px">OK</button></form>${BAD ? '<p style="color:#c00">Wrong code (' + BAD + '/5)</p>' : ''}</body>`, 'text/html');
  if (u.pathname === '/') return send(res, 200, PAGE.replace('__TOKEN__', TOKEN), 'text/html');
  if (u.pathname === '/api/status') {
    const st = readState(), v = fs.existsSync('.dev.vars') ? fs.readFileSync('.dev.vars', 'utf8') : '';
    return send(res, 200, { state: st, wrangler: fs.existsSync('node_modules/wrangler/package.json'), gdriveLocal: /GDRIVE_REFRESH_TOKEN=\S/.test(v), localPw: /APP_PASSWORD=\S/.test(v), local: local && { port: local.port }, job: job && { title: job.title, done: job.done, code: job.code }, node: process.version });
  }
  if (u.pathname === '/api/passwords') {
    const o = pwRead(), v = fs.existsSync('.dev.vars') ? fs.readFileSync('.dev.vars', 'utf8') : '', m = v.match(/^APP_PASSWORD=(.+)$/m);
    if (m && !o.local) o.local = { value: m[1], at: null };
    return send(res, 200, o);
  }
  if (u.pathname === '/api/log') { const from = +u.searchParams.get('from') || 0; return send(res, 200, { lines: LOG.slice(from), next: LOG.length, job: job && { done: job.done, code: job.code } }); }
  if (u.pathname === '/api/act' && req.method === 'POST') {
    if (req.headers['x-admin'] !== TOKEN) return send(res, 403, { error: 'csrf' });
    let b = ''; req.on('data', d => { b += d; if (b.length > 1e5) req.destroy(); });
    req.on('end', () => { let j = {}; try { j = JSON.parse(b); } catch (e) { } send(res, 200, act(j.action, j.p || {})); });
    return;
  }
  send(res, 404, 'not found', 'text/plain');
}).listen(opt.port, '127.0.0.1', function () {
  const port = this.address().port, base = `http://127.0.0.1:${port}`, url = `${base}/?t=${TOKEN}`;
  console.log('\nAI_MSc_QIAU admin panel\n\nOpen this address:\n' + base + '\nand type this code:  ' + TOKEN + '\n\n(or open the direct link:)\n' + url + '\n\nStop with Ctrl+C\n');
  const termux = !!process.env.TERMUX_VERSION || /com\.termux/.test(process.env.PREFIX || '');
  if (termux) console.log('Termux: the browser opens by itself. If it does not, open ' + base + ' in your browser and type the code above.\n');
  if (opt.open && !process.env.NO_BROWSER) { try { const [c, a] = termux ? ['termux-open-url', [url]] : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]; spawn(c, a, { stdio: 'ignore', detached: true }).on('error', () => { }).unref(); } catch (e) { } }
}).on('error', e => { if (e.code === 'EADDRINUSE') { console.error('Port ' + opt.port + ' is busy; try: node scripts/admin.mjs --port ' + (opt.port + 1)); process.exit(1); } throw e; });

/* ---------- page ---------- */
const PAGE = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'admin.html'), 'utf8');
