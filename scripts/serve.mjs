#!/usr/bin/env node
// Run the app locally without Cloudflare (Windows, macOS, Linux or Termux):
//   node scripts/serve.mjs                         store in the ./assets folder (real folder structure)
//   node scripts/serve.mjs --dir ~/Documents/qiau  any folder (e.g. inside a synced Google Drive folder)
//   node scripts/serve.mjs --storage gdrive        store directly in Google Drive (run --gdrive-login first)
//   node scripts/serve.mjs --gdrive-login          sign in to Google and save the token in .dev.vars
// Options: --port 8787  --host 127.0.0.1
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import worker from '../src/worker.js';
import { gdriveAuth } from './gdrive-auth.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2), opt = { port: 8787, host: '127.0.0.1', dir: path.join(ROOT, 'assets'), storage: 'folder', login: false };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--port') opt.port = +argv[++i]; else if (a === '--host') opt.host = argv[++i]; else if (a === '--dir') opt.dir = path.resolve(argv[++i].replace(/^~(?=$|\/)/, process.env.HOME || ''));
  else if (a === '--storage') opt.storage = argv[++i]; else if (a === '--gdrive-login') opt.login = true;
  else { console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 8).join('\n').replace(/^\/\/ ?/gm, '')); process.exit(a === '-h' || a === '--help' ? 0 : 1); }
}
if (!['folder', 'gdrive'].includes(opt.storage)) { console.error('--storage must be folder or gdrive'); process.exit(1); }

const VARS = path.join(ROOT, '.dev.vars');
const vars = {};
if (fs.existsSync(VARS)) for (const l of fs.readFileSync(VARS, 'utf8').split('\n')) { const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/); if (m && !l.trim().startsWith('#')) vars[m[1]] = m[2]; }

if (opt.login) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const id = vars.GDRIVE_CLIENT_ID || (await rl.question('Client ID: ')).trim(), sec = vars.GDRIVE_CLIENT_SECRET || (await rl.question('Client Secret: ')).trim(); rl.close();
  const rt = await gdriveAuth(id, sec);
  Object.assign(vars, { GDRIVE_CLIENT_ID: id, GDRIVE_CLIENT_SECRET: sec, GDRIVE_REFRESH_TOKEN: rt });
  fs.writeFileSync(VARS, Object.entries(vars).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
  console.log('Token saved to .dev.vars. Now run:  node scripts/serve.mjs --storage gdrive'); process.exit(0);
}

/* Folder storage: implements the KV interface on top of real files */
const TYPES = { '.md': 'text/markdown', '.txt': 'text/plain', '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.html': 'text/html', '.json': 'application/json' };
const safe = k => { const rel = k.replace(/^fs\//, ''), full = path.resolve(opt.dir, rel); if (full !== opt.dir && !full.startsWith(opt.dir + path.sep)) throw new Error('bad path'); return full; };
function walk(d, base, out) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name), rel = base + e.name; if (e.isDirectory()) walk(f, rel + '/', out); else if (!e.name.startsWith('.')) { const st = fs.statSync(f); out.push({ name: 'fs/' + rel, metadata: { size: st.size, mtime: st.mtimeMs } }); } } }
const folderKV = {
  async list({ prefix }) { const out = []; if (fs.existsSync(opt.dir)) walk(opt.dir, '', out); return { list_complete: true, keys: out.filter(k => k.name.startsWith(prefix)) }; },
  async getWithMetadata(k) { const f = safe(k); if (!fs.existsSync(f)) return { value: null, metadata: null }; const b = fs.readFileSync(f); return { value: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), metadata: { type: TYPES[path.extname(f).toLowerCase()] || 'application/octet-stream' } }; },
  async put(k, buf) { const f = safe(k); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, Buffer.from(buf)); },
  async delete(k) { fs.rmSync(safe(k), { force: true }); }
};

const hasAuth = !!(vars.APP_PASSWORD && vars.SESSION_SECRET);
const env = {
  ...vars, NO_AUTH: hasAuth ? '' : '1', MULTI_USER: hasAuth ? '' : '0', APP_PASSWORD: vars.APP_PASSWORD || 'local', SESSION_SECRET: vars.SESSION_SECRET || 'local',
  ASSETS: { fetch: async req => {
    let p = decodeURIComponent(new URL(req.url).pathname); if (p === '/') p = '/index.html';
    const f = path.resolve(ROOT, 'public', '.' + p), pub = path.join(ROOT, 'public') + path.sep;
    if (!f.startsWith(pub) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return new Response('not found', { status: 404 });
    const T = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };
    return new Response(fs.readFileSync(f), { headers: { 'Content-Type': T[path.extname(f)] || 'application/octet-stream' } });
  } }
};
if (opt.storage === 'gdrive') {
  if (!(vars.GDRIVE_CLIENT_ID && vars.GDRIVE_CLIENT_SECRET && vars.GDRIVE_REFRESH_TOKEN)) { console.error('Run this first:  node scripts/serve.mjs --gdrive-login'); process.exit(1); }
  env.STORAGE = 'gdrive';
} else { fs.mkdirSync(opt.dir, { recursive: true }); Object.assign(env, { KV: folderKV, KV_LABEL: 'پوشهٔ محلی', KV_MAX: String(200 * 1024 * 1024), STORAGE: 'kv' }); }

http.createServer(async (q, s) => {
  try {
    const ch = []; for await (const c of q) ch.push(c); const body = Buffer.concat(ch);
    const r = await worker.fetch(new Request(`http://${q.headers.host}${q.url}`, { method: q.method, headers: q.headers, body: ['GET', 'HEAD'].includes(q.method) ? undefined : body, redirect: 'manual' }), env);
    const h = {}; r.headers.forEach((v, k) => h[k] = v); const sc = r.headers.getSetCookie?.(); if (sc?.length) h['set-cookie'] = sc;
    s.writeHead(r.status, h); s.end(Buffer.from(await r.arrayBuffer()));
  } catch (e) { console.error(e); s.writeHead(500); s.end('server error'); }
}).listen(opt.port, opt.host, () => {
  console.log(`\nAI_MSc_QIAU  ->  http://${opt.host === '0.0.0.0' ? 'localhost' : opt.host}:${opt.port}`);
  console.log('Storage: ' + (opt.storage === 'gdrive' ? 'Google Drive' : 'folder ' + opt.dir) + (hasAuth ? '  | accounts ON: admin login + user sign-up (admin page: /admin)' : '  | no accounts (single user, this device only)'));
  if (opt.host !== '127.0.0.1' && !hasAuth) console.log('WARNING: open on the network without a password; set APP_PASSWORD and SESSION_SECRET in .dev.vars.');
  console.log('Stop: Ctrl+C');
});
