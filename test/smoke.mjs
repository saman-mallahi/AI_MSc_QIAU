// تست دودی Worker با R2 و KV جعلی: node test/smoke.mjs
import worker from '../src/worker.js';
import assert from 'node:assert/strict';

function makeEnv(kind, store) {
  const base = { APP_PASSWORD: 'pass123', SESSION_SECRET: 'sec', ASSETS: { fetch: async () => new Response('<h1>app</h1>', { headers: { 'Content-Type': 'text/html' } }) } };
  if (kind === 'r2') return { ...base, DATA: {
    async list({ prefix }) { return { truncated: false, objects: [...store].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => ({ key: k, size: v.buf.byteLength, uploaded: new Date() })) }; },
    async get(k) { const v = store.get(k); return v && { body: new Blob([v.buf]).stream(), httpMetadata: { contentType: v.type } }; },
    async put(k, body, o) { store.set(k, { buf: await new Response(body).arrayBuffer(), type: o.httpMetadata.contentType }); },
    async delete(k) { store.delete(k); } } };
  return { ...base, KV: {
    async list({ prefix }) { return { list_complete: true, keys: [...store].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => ({ name: k, metadata: v.meta })) }; },
    async getWithMetadata(k) { const v = store.get(k); return { value: v ? v.buf : null, metadata: v?.meta }; },
    async put(k, buf, o) { store.set(k, { buf, meta: o.metadata }); },
    async delete(k) { store.delete(k); } } };
}

for (const kind of ['kv', 'r2']) {
  const store = new Map(), env = makeEnv(kind, store);
  const call = (path, init = {}) => worker.fetch(new Request('https://x.dev' + path, init), env);
  const H = { 'X-Requested-With': 'kb' };
  let r = await call('/'); assert.equal(r.status, 303); assert.equal(r.headers.get('Location'), '/login');
  r = await call('/api/fs?list'); assert.equal(r.status, 401);
  for (const pth of ['/manifest.webmanifest', '/sw.js', '/icons/icon-192.png']) { r = await call(pth); assert.equal(r.status, 200, 'public PWA file ' + pth); }
  r = await call('/icons/../api/fs'); assert.notEqual(r.status, 200, 'no traversal to api');
  r = await call('/login', { method: 'POST', body: new URLSearchParams({ password: 'wrong' }) }); assert.equal(r.status, 401);
  r = await call('/login', { method: 'POST', body: new URLSearchParams({ password: ' pass123 ' }) }); assert.equal(r.status, 303);
  const sid = r.headers.get('Set-Cookie').split(';')[0];
  const A = { ...H, Cookie: sid };
  r = await call('/'); assert.equal(r.status, 303);
  r = await call('/', { headers: { Cookie: sid } }); assert.equal(r.status, 303); assert.equal(r.headers.get('Location'), '/admin', 'admin lands on the control panel, not the study app');
  assert.match(await (await call('/admin', { headers: { Cookie: sid } })).text(), /پنل مدیریت/, 'admin panel page');
  r = await call('/api/fs/notes/a%20b.md', { method: 'PUT', headers: { ...A, 'Content-Type': 'text/markdown' }, body: 'سلام' }); assert.equal(r.status, 200);
  r = await call('/api/fs/notes/x.md', { method: 'PUT', headers: { Cookie: sid }, body: 'x' }); assert.equal(r.status, 403, 'CSRF header required');
  r = await call('/api/fs/..%2Fsecret', { method: 'PUT', headers: A, body: 'x' }); assert.equal(r.status, 400);
  r = await call('/api/fs?list', { headers: A }); const l = await r.json(); assert.deepEqual(l.map(f => f.path), ['notes/a b.md']); assert.equal(l[0].size, 8);
  r = await call('/api/fs/notes/a%20b.md', { headers: A }); assert.equal(await r.text(), 'سلام'); assert.equal(r.headers.get('Content-Type'), 'text/markdown');
  r = await call('/api/fs/none.md', { headers: A }); assert.equal(r.status, 404);
  if (kind === 'kv') { r = await call('/api/fs/big.bin', { method: 'PUT', headers: { ...A, 'Content-Length': String(30 * 1024 * 1024) }, body: 'x' }); assert.equal(r.status, 413); }
  r = await call('/api/fs/notes/a%20b.md', { method: 'DELETE', headers: A }); assert.equal(store.size, 0);
  r = await call('/api/fs?list', { headers: { Cookie: sid.replace(/.$/, c => c === '0' ? '1' : '0') } }); assert.equal(r.status, 401, 'tampered cookie');
  env.APP_PASSWORD = 'new'; r = await call('/api/fs?list', { headers: A }); assert.equal(r.status, 401, 'password change invalidates sessions');
  const e2 = { ...env, KV: undefined, DATA: undefined, APP_PASSWORD: 'p' }; r = await worker.fetch(new Request('https://x.dev/'), e2); assert.equal(r.status, 503);
  console.log(kind.toUpperCase(), '✓');
}

/* ---------- Google Drive (با Google جعلی) + تعویض/کپی بین ذخیره‌سازها ---------- */
{
  const files = new Map(); let n = 0, tokenCalls = 0;
  const realFetch = globalThis.fetch;
  const matchQ = (q, f) => { const m = [...q.matchAll(/key='(\w+)' and value='(\w+)'/g)]; return !f.trashed && m.every(([, k, v]) => f.appProperties?.[k] === v); };
  globalThis.fetch = async (url, init = {}) => {
    url = String(url); const u = new URL(url), j = o => new Response(JSON.stringify(o), { headers: { 'Content-Type': 'application/json' } });
    if (u.host === 'oauth2.googleapis.com') { tokenCalls++; return j({ access_token: 'AT', expires_in: 3600 }); }
    assert.equal(init.headers.Authorization, 'Bearer AT');
    const idm = u.pathname.match(/files\/([^/]+)$/);
    if (u.pathname === '/drive/v3/files' && (!init.method || init.method === 'GET')) { const q = u.searchParams.get('q'); return j({ files: [...files.values()].filter(f => matchQ(q, f)).map(f => ({ id: f.id, mimeType: f.mimeType, description: f.description, size: String(f.buf?.byteLength || 0), modifiedTime: new Date().toISOString() })) }); }
    if (u.pathname === '/drive/v3/files' && init.method === 'POST') { const m = JSON.parse(init.body); const f = { id: 'id' + ++n, ...m, buf: null }; files.set(f.id, f); return j({ id: f.id }); }
    if (u.pathname === '/upload/drive/v3/files' && init.method === 'POST') {
      const txt = Buffer.from(await new Response(init.body).arrayBuffer()), B = init.headers['Content-Type'].split('boundary=')[1];
      const parts = txt.toString('latin1').split('--' + B).slice(1, -1); const metaS = parts[0].split('\r\n\r\n')[1].replace(/\r\n$/, '');
      const meta = JSON.parse(Buffer.from(metaS, 'latin1').toString('utf8')); const bodyS = parts[1].split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n$/, '');
      const f = { id: 'id' + ++n, ...meta, buf: Buffer.from(bodyS, 'latin1') }; files.set(f.id, f); return j({ id: f.id });
    }
    if (idm && u.pathname.startsWith('/upload/') && init.method === 'PATCH') { files.get(idm[1]).buf = Buffer.from(await new Response(init.body).arrayBuffer()); return j({}); }
    if (idm && u.searchParams.get('alt') === 'media') { const f = files.get(idm[1]); return f ? new Response(f.buf) : new Response('', { status: 404 }); }
    if (idm && init.method === 'PATCH') { Object.assign(files.get(idm[1]), JSON.parse(init.body)); return j({}); }
    return new Response('unexpected ' + url, { status: 500 });
  };
  const kvStore = new Map(), mkEnv = () => ({ ...makeEnv('kv', kvStore), STORAGE: 'gdrive', GDRIVE_CLIENT_ID: 'c', GDRIVE_CLIENT_SECRET: 's', GDRIVE_REFRESH_TOKEN: 'r' });
  const env = mkEnv(); const call = (path, init = {}) => worker.fetch(new Request('https://x.dev' + path, init), env);
  let r = await call('/login', { method: 'POST', body: new URLSearchParams({ password: 'pass123' }) });
  const A = { 'X-Requested-With': 'kb', Cookie: r.headers.get('Set-Cookie').split(';')[0] };
  r = await call('/api/backends', { headers: A }); const bk = await r.json(); assert.equal(bk.current, 'gdrive'); assert.deepEqual(bk.available.map(x => x.id).sort(), ['gdrive', 'kv']);
  const put = (p, body, t = 'text/markdown') => call('/api/fs/' + p.split('/').map(encodeURIComponent).join('/'), { method: 'PUT', headers: { ...A, 'Content-Type': t }, body });
  assert.equal((await put('notes/c07/یادداشت.md', 'سلام دنیا')).status, 200);
  assert.equal((await put('courses/c07/handouts/a.txt', 'abc', 'text/plain')).status, 200);
  assert.equal((await put('notes/c07/یادداشت.md', 'ویرایش‌شده')).status, 200);
  const folders = [...files.values()].filter(f => f.mimeType === 'application/vnd.google-apps.folder').map(f => f.name).sort();
  assert.deepEqual(folders, ['AI_MSc_QIAU', 'c07', 'c07', 'courses', 'handouts', 'notes'], 'real folder tree'); 
  r = await call('/api/fs?list', { headers: A }); const l = await r.json(); assert.deepEqual(l.map(f => f.path).sort(), ['courses/c07/handouts/a.txt', 'notes/c07/یادداشت.md']);
  r = await call('/api/fs/notes/c07/' + encodeURIComponent('یادداشت.md'), { headers: A }); assert.equal(await r.text(), 'ویرایش‌شده'); assert.equal(r.headers.get('Content-Type'), 'text/markdown');
  assert.equal((await call('/api/fs/nope.txt', { headers: A })).status, 404);
  assert.equal(tokenCalls, 1, 'access token cached');
  // کپی از gdrive به kv با ?b=
  const got = await (await call('/api/fs/courses/c07/handouts/a.txt', { headers: A })).text();
  assert.equal((await call('/api/fs/courses/c07/handouts/a.txt?b=kv', { method: 'PUT', headers: { ...A, 'Content-Type': 'text/plain' }, body: got })).status, 200);
  r = await call('/api/fs?list&b=kv', { headers: A }); assert.deepEqual((await r.json()).map(f => f.path), ['courses/c07/handouts/a.txt']);
  assert.equal((await call('/api/fs?list&b=r2', { headers: A })).status, 400, 'unconfigured backend rejected');
  r = await call('/api/fs/courses/c07/handouts/a.txt', { method: 'DELETE', headers: A }); assert.equal((await (await call('/api/fs?list', { headers: A })).json()).length, 1);
  globalThis.fetch = realFetch;
  console.log('GDRIVE + switch ✓');
}

/* ---------- multi-user: signup, isolation, quota, admin, per-user Google Drive ---------- */
{
  const store = new Map(), base = makeEnv('kv', store), env = { ...base, USER_GDRIVE_CLIENT_ID: 'wc', USER_GDRIVE_CLIENT_SECRET: 'ws' };
  const call = (path, init = {}) => worker.fetch(new Request('https://x.dev' + path, init), env);
  const H = { 'X-Requested-With': 'kb' }, form = o => ({ method: 'POST', body: new URLSearchParams(o) });
  const ck = r => r.headers.get('Set-Cookie').split(';')[0];
  const signup = async (u, p = 'password1', extra = {}) => call('/signup', form({ username: u, password: p, password2: p, ...extra }));
  const put = (A, p, body, extra = {}) => call('/api/fs/' + p, { method: 'PUT', headers: { ...A, ...extra }, body });
  const list = async A => (await (await call('/api/fs', { headers: A })).json()).map(f => f.path);
  const post = (A, path, o) => call(path, { method: 'POST', headers: { ...A, 'Content-Type': 'application/json' }, body: JSON.stringify(o) });

  let r = await call('/login'); assert.match(await r.text(), /ثبت‌نام/, 'signup tab shown');
  r = await signup('ali'); assert.equal(r.status, 303); const ali = { ...H, Cookie: ck(r) };
  r = await signup('bob'); const bob = { ...H, Cookie: ck(r) };
  for (const [u, p, ex, why] of [['ali', 'password1', {}, 'duplicate'], ['admin', 'password1', {}, 'reserved'], ['x', 'password1', {}, 'short name'], ['Bad Name', 'password1', {}, 'chars'], ['carl', 'short', {}, 'short pw'], ['dan', 'password1', { website: 'bot' }, 'honeypot']])
    assert.equal((await signup(u, p, ex)).status, 400, why);
  r = await call('/signup', form({ username: 'eve', password: 'password1', password2: 'different1' })); assert.equal(r.status, 400, 'mismatch');

  assert.equal((await put(ali, 'notes/a.md', 'ali-secret')).status, 200); assert.equal((await put(bob, 'notes/b.md', 'bob-secret')).status, 200);
  r = await call('/login', form({ password: 'pass123' })); const adm = { ...H, Cookie: ck(r) };
  assert.equal((await put(adm, 'notes/root.md', 'admin-data')).status, 200);
  assert.equal(await (await call('/', { headers: ali })).text(), '<h1>app</h1>', 'users get the app');
  assert.deepEqual(await list(ali), ['notes/a.md']); assert.deepEqual(await list(bob), ['notes/b.md']); assert.deepEqual(await list(adm), ['notes/root.md'], 'admin root listing hides users and _sys');
  assert.equal((await call('/api/fs/notes/a.md', { headers: bob })).status, 404, 'bob cannot read alis file');
  assert.equal((await call('/api/fs/u/ali/notes/a.md', { headers: adm })).status, 400, 'admin root cannot read u/ through the file API');
  assert.equal((await call('/api/fs/..%2F..%2Fu%2Fali%2Fnotes%2Fa.md', { headers: bob })).status, 400, 'traversal');
  assert.equal((await call('/api/fs/notes/root.md', { headers: ali })).status, 404, 'user cannot read admin data');

  // login / logout / wrong password
  r = await call('/login', form({ username: 'ali', password: 'password1' })); assert.equal(r.status, 303);
  assert.equal((await call('/login', form({ username: 'ali', password: 'nope' }))).status, 401);
  assert.equal((await call('/login', form({ username: 'nobody', password: 'password1' }))).status, 401);
  assert.equal((await call('/admin', { headers: ali })).status, 303, 'users cannot open /admin'); assert.equal((await call('/api/admin/state', { headers: ali })).status, 403);

  // quota (admin config)
  r = await post(adm, '/api/admin/config', { signup: 'open', quotaMB: 1 }); assert.equal(r.status, 200);
  assert.equal((await put(ali, 'big.bin', 'x', { 'Content-Length': String(2 * 1048576) })).status, 413, 'quota');
  assert.equal((await put(ali, 'small.bin', 'x', { 'Content-Length': '1' })).status, 200);

  // user changes own password: wrong old rejected, new works, other sessions signed out
  assert.equal((await post(ali, '/api/password', { old: 'bad', next: 'newpassword1' })).status, 403);
  assert.equal((await post(ali, '/api/password', { old: 'password1', next: 'short' })).status, 400);
  r = await post(ali, '/api/password', { old: 'password1', next: 'newpassword1' }); assert.equal(r.status, 200); const ali2 = { ...H, Cookie: ck(r) };
  assert.equal((await call('/api/fs', { headers: ali })).status, 401, 'old session signed out'); assert.equal((await call('/api/fs', { headers: ali2 })).status, 200);

  // admin: state, reset password, disable, purge, delete
  r = await call('/api/admin/state', { headers: adm }); const st = await r.json(); assert.deepEqual(st.users.map(u => u.name).sort(), ['ali', 'bob']); assert.equal(st.config.quotaMB, 1);
  r = await (await post(adm, '/api/admin/user', { action: 'reset-password', name: 'bob', password: 'resetpass1' })).json(); assert.equal(r.password, 'resetpass1');
  assert.equal((await call('/api/fs', { headers: bob })).status, 401, 'reset signs the user out');
  r = await call('/login', form({ username: 'bob', password: 'resetpass1' })); assert.equal(r.status, 303); const bob2 = { ...H, Cookie: ck(r) };
  await post(adm, '/api/admin/user', { action: 'disable', name: 'ali' }); assert.equal((await call('/api/fs', { headers: ali2 })).status, 401, 'disabled'); assert.equal((await call('/login', form({ username: 'ali', password: 'newpassword1' }))).status, 401);
  await post(adm, '/api/admin/user', { action: 'enable', name: 'ali' }); assert.equal((await call('/api/fs', { headers: ali2 })).status, 200);
  await post(adm, '/api/admin/user', { action: 'purge-data', name: 'ali' }); assert.deepEqual(await list(ali2), []);
  assert.equal((await post(adm, '/api/admin/user', { action: 'reset-password', name: 'bob', password: 'x' })).status, 400, 'short admin-set password');
  assert.equal((await post({ ...adm, 'X-Requested-With': '' }, '/api/admin/config', { signup: 'closed' })).status, 403, 'admin API needs CSRF header');

  // signup modes
  await post(adm, '/api/admin/config', { signup: 'closed' }); assert.equal((await signup('zed')).status, 400);
  assert.equal((await post(adm, '/api/admin/config', { signup: 'invite', invite: '' })).status, 400);
  await post(adm, '/api/admin/config', { signup: 'invite', invite: 'letmein' });
  assert.equal((await signup('zed')).status, 400); assert.equal((await signup('zed', 'password1', { invite: 'letmein' })).status, 303);

  // per-user Google Drive: start -> callback (state is signed) -> backends switch -> disconnect
  const realFetch = globalThis.fetch; let tokenBody;
  globalThis.fetch = async (u, i) => String(u).startsWith('https://oauth2.googleapis.com') ? (tokenBody = new URLSearchParams(i.body), new Response(JSON.stringify({ refresh_token: 'USER_RT', access_token: 'AT', expires_in: 3600 }))) : realFetch(u, i);
  r = await call('/oauth/google/start', { headers: bob2 }); assert.equal(r.status, 303); const g = new URL(r.headers.get('Location'));
  assert.equal(g.searchParams.get('client_id'), 'wc'); assert.equal(g.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.file'); assert.equal(g.searchParams.get('access_type'), 'offline'); assert.equal(g.searchParams.get('redirect_uri'), 'https://x.dev/oauth/google/callback');
  r = await call('/oauth/google/callback?code=c&state=bad.sig'); assert.match(r.headers.get('Location'), /drive=bad/, 'forged state rejected');
  r = await call('/oauth/google/callback?code=c1&state=' + encodeURIComponent(g.searchParams.get('state'))); assert.match(r.headers.get('Location'), /drive=ok/);
  assert.equal(tokenBody.get('client_secret'), 'ws'); assert.equal(tokenBody.get('code'), 'c1');
  let bk = await (await call('/api/backends', { headers: bob2 })).json(); assert.equal(bk.current, 'gdrive'); assert.equal(bk.me.driveConnected, true); assert.deepEqual(bk.available.map(x => x.id).sort(), ['gdrive', 'kv']);
  globalThis.fetch = realFetch;
  assert.equal((await post(bob2, '/api/drive/disconnect', {})).status, 200); bk = await (await call('/api/backends', { headers: bob2 })).json(); assert.equal(bk.current, 'kv'); assert.equal(bk.me.driveConnected, false);

  // delete user: record and files gone
  assert.equal((await put(bob2, 'n.md', 'x')).status, 200);
  await post(adm, '/api/admin/user', { action: 'delete', name: 'bob' });
  assert.equal([...store.keys()].some(k => k.startsWith('fs/u/bob/') || k === 'fs/_sys/users/bob.json'), false, 'deleted user data removed'); assert.equal((await call('/api/fs', { headers: bob2 })).status, 401);
  // MULTI_USER=0 (local mode with password): signup and user logins are off
  const solo = { ...env, MULTI_USER: '0' }; r = await worker.fetch(new Request('https://x.dev/signup', form({ username: 'q1q1', password: 'password1', password2: 'password1' })), solo); assert.equal(r.status, 403);
  console.log('USERS ✓');
}

/* ---------- email verification (Brevo mocked): sign-up code, resend, forgot password ---------- */
{
  const store = new Map(), env = { ...makeEnv('kv', store), BREVO_API_KEY: 'bk', MAIL_FROM: 'noreply@example.com' };
  const call = (path, init = {}) => worker.fetch(new Request('https://x.dev' + path, init), env);
  const form = o => ({ method: 'POST', body: new URLSearchParams(o) }), ck = r => r.headers.get('Set-Cookie').split(';')[0];
  const realFetch = globalThis.fetch, mails = []; let failMail = false;
  globalThis.fetch = async (u, i) => { if (String(u) !== 'https://api.brevo.com/v3/smtp/email') return realFetch(u, i); if (failMail) return new Response('x', { status: 500 });
    const b = JSON.parse(i.body); assert.equal(i.headers['api-key'], 'bk'); assert.equal(b.sender.email, 'noreply@example.com'); mails.push({ to: b.to[0].email, code: b.textContent.match(/\d{6}/)[0] }); return new Response('{}', { status: 201 }); };
  const last = () => mails[mails.length - 1];

  assert.match(await (await call('/login?view=signup')).text(), /type="email"/, 'signup asks for email');
  let r = await call('/signup', form({ email: 'Sara@Example.com', username: 'sara', password: 'password1', password2: 'password1' }));
  assert.equal(r.status, 200); assert.match(await r.text(), /کد ۶ رقمی/); assert.equal(mails.length, 1); assert.equal(last().to, 'sara@example.com');
  assert.equal((await call('/login', form({ username: 'sara', password: 'password1' }))).status, 401, 'no account before the code is confirmed');
  r = await call('/signup/resend', form({ email: 'sara@example.com' })); assert.match(await r.text(), /صبر/); assert.equal(mails.length, 1, 'resend cooldown');
  assert.equal((await call('/signup/verify', form({ email: 'sara@example.com', code: last().code === '000000' ? '111111' : '000000' }))).status, 400, 'wrong code');
  r = await call('/signup/verify', form({ email: 'sara@example.com', code: last().code })); assert.equal(r.status, 303); const sara = { 'X-Requested-With': 'kb', Cookie: ck(r) };
  assert.equal((await call('/api/backends', { headers: sara })).status, 200); assert.equal((await (await call('/api/backends', { headers: sara })).json()).me.email, 'sara@example.com');
  assert.equal((await call('/signup/verify', form({ email: 'sara@example.com', code: last().code }))).status, 400, 'code is single use');
  r = await call('/signup', form({ email: 'sara@example.com', username: 'other', password: 'password1', password2: 'password1' })); assert.equal(r.status, 400, 'duplicate email');
  assert.equal((await call('/login', form({ username: 'SARA@example.com', password: 'password1', mode: 'user' }))).status, 303, 'login with email');
  assert.equal((await call('/login', form({ username: 'admin', password: 'pass123', mode: 'user' }))).status, 401, 'admin cannot sign in through the user form');
  assert.equal((await call('/login', form({ password: 'pass123', mode: 'admin' }))).status, 303, 'admin form');

  // lock after 5 wrong codes
  await call('/signup', form({ email: 'lock@example.com', username: 'lockme', password: 'password1', password2: 'password1' })); const good = last().code;
  for (let i = 0; i < 5; i++) await call('/signup/verify', form({ email: 'lock@example.com', code: good === '123456' ? '654321' : '123456' }));
  assert.equal((await call('/signup/verify', form({ email: 'lock@example.com', code: good }))).status, 400, 'locked after 5 tries');

  // mail provider failure -> clear error, nothing stored
  failMail = true; r = await call('/signup', form({ email: 'down@example.com', username: 'downer', password: 'password1', password2: 'password1' })); assert.equal(r.status, 400); assert.match(await r.text(), /ارسال ایمیل ناموفق/); failMail = false;

  // forgot password: same answer for unknown emails, code works once, other sessions are signed out
  const n0 = mails.length; r = await call('/forgot', form({ email: 'nobody@example.com' })); assert.match(await r.text(), /اگر این ایمیل ثبت شده/); assert.equal(mails.length, n0, 'no mail for unknown address');
  r = await call('/forgot', form({ email: 'sara@example.com' })); assert.equal(mails.length, n0 + 1); const rc = last().code;
  assert.equal((await call('/reset', form({ email: 'sara@example.com', code: rc, password: 'short', password2: 'short' }))).status, 400);
  assert.equal((await call('/reset', form({ email: 'sara@example.com', code: rc, password: 'brandnew1', password2: 'brandnew1' }))).status, 303);
  assert.equal((await call('/reset', form({ email: 'sara@example.com', code: rc, password: 'again1234', password2: 'again1234' }))).status, 400, 'reset code is single use');
  assert.equal((await call('/api/fs', { headers: sara })).status, 401, 'old session signed out'); assert.equal((await call('/login', form({ username: 'sara', password: 'password1' }))).status, 401); assert.equal((await call('/login', form({ username: 'sara', password: 'brandnew1' }))).status, 303);

  // admin sees the email; deleting the user frees it
  r = await call('/login', form({ password: 'pass123' })); const adm = { 'X-Requested-With': 'kb', Cookie: ck(r) };
  assert.equal((await (await call('/api/admin/state', { headers: adm })).json()).users[0].email, 'sara@example.com');
  await call('/api/admin/user', { method: 'POST', headers: { ...adm, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'delete', name: 'sara' }) });
  r = await call('/signup', form({ email: 'sara@example.com', username: 'sara2', password: 'password1', password2: 'password1' })); assert.equal(r.status, 200, 'email reusable after delete');
  globalThis.fetch = realFetch; console.log('EMAIL ✓');
}

/* ---------- AI assistant: status, chat, daily cap, safe page fetch ---------- */
{
  const store = new Map(), seen = []; const ai = { run: async (m, o) => { seen.push(o.messages); return { response: 'ok:' + o.messages.at(-1).content }; } };
  const env = { ...makeEnv('kv', store), AI: ai, AI_DAILY: '2' };
  const call = (path, init = {}) => worker.fetch(new Request('https://x.dev' + path, init), env);
  const H = { 'X-Requested-With': 'kb' }, form = o => ({ method: 'POST', body: new URLSearchParams(o) });
  const r0 = await call('/signup', form({ username: 'zed', password: 'password1', password2: 'password1' })); const A = { ...H, Cookie: r0.headers.get('Set-Cookie').split(';')[0] };
  const chat = (body, hdr = A) => call('/api/ai/chat', { method: 'POST', headers: { ...hdr, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let j = await (await call('/api/ai/status', { headers: A })).json(); assert.equal(j.on, true); assert.equal(j.left, 2);
  assert.equal((await chat({ messages: [{ role: 'user', content: 'hi' }] }, { Cookie: A.Cookie })).status, 403, 'csrf header required');
  let r = await chat({ messages: [{ role: 'user', content: 'hello' }], context: 'ROUTE: #home' }); j = await r.json();
  assert.equal(j.reply, 'ok:hello'); assert.equal(j.left, 1); assert.match(seen[0][0].content, /CONTEXT[\s\S]*ROUTE: #home/, 'context reaches the model');
  assert.equal((await chat({ messages: [{ role: 'assistant', content: 'x' }] })).status, 400, 'last message must be the user');
  assert.equal((await chat({ messages: [{ role: 'user', content: 'again' }] })).status, 200);
  assert.equal((await chat({ messages: [{ role: 'user', content: 'third' }] })).status, 429, 'daily cap');
  // page fetch: private / odd hosts are refused before any request is made
  const realFetch = globalThis.fetch; let hits = 0; globalThis.fetch = async () => { hits++; return new Response('<html><h1>Syllabus</h1><script>x()</script><li>Week 1</li></html>', { headers: { 'content-type': 'text/html' } }); };
  const env2 = { ...env, AI_DAILY: '50' }, call2 = (path, init = {}) => worker.fetch(new Request('https://x.dev' + path, init), env2);
  const fetchU = async u => call2('/api/ai/fetch', { method: 'POST', headers: { ...A, 'Content-Type': 'application/json' }, body: JSON.stringify({ url: u }) });
  for (const bad of ['http://localhost/x', 'http://127.0.0.1/', 'http://10.0.0.5/', 'http://192.168.1.1/', 'http://169.254.169.254/latest', 'http://[::1]/', 'http://2130706433/', 'http://intranet/', 'ftp://example.com/', 'https://user:pw@example.com/', 'https://example.com:8080/', 'file:///etc/passwd', 'http://metadata.google.internal/'])
    assert.equal((await fetchU(bad)).status, 502, 'blocked: ' + bad);
  assert.equal(hits, 0, 'no network request for blocked URLs');
  j = await (await fetchU('https://example.com/syllabus')).json(); assert.equal(j.ok, true); assert.match(j.text, /# Syllabus/); assert.match(j.text, /- Week 1/); assert.doesNotMatch(j.text, /x\(\)/, 'scripts stripped'); assert.equal(hits, 1);
  globalThis.fetch = realFetch;
  // no backend configured
  const off = { ...makeEnv('kv', new Map()) }; const c3 = (p, i = {}) => worker.fetch(new Request('https://x.dev' + p, i), off);
  const r3 = await c3('/signup', form({ username: 'amy', password: 'password1', password2: 'password1' })); const B = { ...H, Cookie: r3.headers.get('Set-Cookie').split(';')[0] };
  assert.equal((await (await c3('/api/ai/status', { headers: B })).json()).on, false);
  assert.equal((await c3('/api/ai/chat', { method: 'POST', headers: { ...B, 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'x' }] }) })).status, 503);
  console.log('AI ✓');
}
