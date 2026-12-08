// Obtain a Google refresh token via the loopback flow (for a Desktop-app OAuth client)
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export const SCOPE = 'https://www.googleapis.com/auth/drive.file';

function openBrowser(url) {
  if (process.env.NO_BROWSER) return;
  try {
    const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => { }).unref();
  } catch (e) { }
}

export function gdriveAuth(clientId, clientSecret, log = console.log) {
  const state = crypto.randomBytes(12).toString('hex');
  return new Promise((resolve, reject) => {
    let redirect;
    const timer = setTimeout(() => { srv.close(); reject(new Error('Timed out waiting for Google approval (5 minutes).')); }, 300000);
    const page = (res, code, msg) => { res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(`<meta charset="utf-8"><body dir="rtl" style="font:18px Tahoma;padding:40px">${msg}</body>`); };
    const srv = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname !== '/cb') { res.writeHead(404); res.end(); return; }
      if (u.searchParams.get('state') !== state) return page(res, 400, 'Invalid request.');
      const err = u.searchParams.get('error'); if (err) { page(res, 400, 'Error: ' + err); clearTimeout(timer); srv.close(); return reject(new Error('Google returned an error: ' + err)); }
      try {
        const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code: u.searchParams.get('code'), client_id: clientId, client_secret: clientSecret, redirect_uri: redirect, grant_type: 'authorization_code' }) });
        const j = await r.json();
        if (!r.ok || !j.refresh_token) throw new Error(j.error_description || j.error || 'No refresh_token received');
        page(res, 200, 'Done. You can close this page and return to the terminal.');
        clearTimeout(timer); srv.close(); resolve(j.refresh_token);
      } catch (e) { page(res, 500, 'Error: ' + e.message); clearTimeout(timer); srv.close(); reject(e); }
    });
    srv.listen(0, '127.0.0.1', () => {
      redirect = `http://127.0.0.1:${srv.address().port}/cb`;
      const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent', state });
      log('If the browser did not open automatically, open this URL:\n' + url);
      openBrowser(url);
    });
  });
}
