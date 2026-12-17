/* Thin API client. Tokens live in sessionStorage (cleared when the tab closes); no balances or financial state are ever
   stored in the browser — the backend ledger is the only source of truth. Access tokens are short-lived (15 min) and are
   renewed transparently with a rotating refresh token. */
const Api = (() => {
  const K = 'waya_token', R = 'waya_refresh';
  let token = '', rt = ''; try { token = sessionStorage.getItem(K) || ''; rt = sessionStorage.getItem(R) || ''; } catch (e) {}
  const put = (k, v) => { try { v ? sessionStorage.setItem(k, v) : sessionStorage.removeItem(k); } catch (e) {} };
  const base = () => window.WAYA_API + '/api/v1';
  const setToken = t => { token = t || ''; put(K, token); if (!t) { rt = ''; put(R, ''); } };
  const setSession = s => { token = s.token || ''; rt = s.refreshToken || ''; put(K, token); put(R, rt); };
  let inflight = null;
  const renew = () => inflight || (inflight = (async () => {
    try { const r = await fetch(base() + '/auth/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refreshToken: rt }) }); if (!r.ok) throw 0; setSession(await r.json()); return true; }
    catch (e) { setToken(''); return false; } finally { inflight = null; }
  })());
  async function call(method, path, body, idem, retried) {
    const h = { 'content-type': 'application/json' };
    if (token) h.authorization = 'Bearer ' + token;
    if (idem) h['idempotency-key'] = idem;
    let r;
    try { r = await fetch(base() + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined }); }
    catch (e) { const er = new Error('Cannot reach Waya right now. Check your connection and try again.'); er.code = 'NETWORK'; throw er; }
    if (r.status === 401 && !retried && rt && token && !path.startsWith('/auth/') && await renew()) return call(method, path, body, idem, true);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const er = new Error((j.error && j.error.message) || 'Something went wrong'); er.code = (j.error && j.error.code) || 'ERROR'; er.status = r.status; throw er; }
    return j;
  }
  return { call, setToken, setSession, hasToken: () => !!token, get: p => call('GET', p), post: (p, b, i) => call('POST', p, b, i), del: p => call('DELETE', p), newKey: () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()) };
})();
