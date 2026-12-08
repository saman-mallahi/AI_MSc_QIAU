// تست جریان OAuth گوگل با سرور جعلی: node test/auth.mjs
import { gdriveAuth } from '../scripts/gdrive-auth.mjs';
import assert from 'node:assert/strict';
process.env.NO_BROWSER = '1';
const real = fetch; let posted;
globalThis.fetch = async (u, i) => String(u).startsWith('https://oauth2.googleapis.com') ? (posted = new URLSearchParams(i.body), new Response(JSON.stringify({ refresh_token: 'RT123' }))) : real(u, i);
let authUrl; const p = gdriveAuth('cid', 'sec', m => { authUrl = m.split('\n')[1]; });
await new Promise(r => setTimeout(r, 200));
const q = new URL(authUrl).searchParams; assert.equal(q.get('scope'), 'https://www.googleapis.com/auth/drive.file'); assert.equal(q.get('access_type'), 'offline');
let r = await real(q.get('redirect_uri') + '?code=abc&state=bad'); assert.equal(r.status, 400);
r = await real(q.get('redirect_uri') + '?code=abc&state=' + q.get('state')); assert.equal(r.status, 200);
assert.equal(await p, 'RT123'); assert.equal(posted.get('code'), 'abc'); assert.equal(posted.get('client_secret'), 'sec');
console.log('OAuth ✓');
