import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';

const resident = 'legacy-iris-user';
const account = '4fc291c0-fc53-4070-ae41-ce61e664238f';
const record = '5a3913c0-fc53-4070-ae41-ce61e664238f';
const code = 'c'.repeat(43);
const identitySecret = 'test-identity-secret-not-for-production';
const modelSecret = 'test-model-secret-not-for-production';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test('DA1 exchanges a portal code and checks the session on protected routes', async (t) => {
  const attempts = new Map();
  const sessions = new Map();
  let role = 'USER';
  let challenge;
  let exchangeCalls = 0;
  let authenticatedAt = Date.now() - 60_000;
  let modelCalls = 0;
  let deletion;
  let inserted;
  const recordDate = '2026-03-20T01:02:03+00:00';
  const firstPage = Array.from({ length: 500 }, (_, i) => ({
    id: '5a3913c0-fc53-4070-ae41-' + (1000 - i).toString().padStart(12, '0'),
    created_at: recordDate,
  }));
  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://test.invalid');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    const json = (data) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    try {
      switch (url.pathname) {
        case '/account/portal/da1/exchange':
          assert.equal(req.headers['x-da1-client'], identitySecret);
          assert.equal(body.code, code);
          assert.equal(createHash('sha256').update(body.verifier).digest('base64url'), challenge);
          exchangeCalls++;
          return json({ ...(exchangeCalls > 1 ? {app_admin:true,site_owner:false} : {}), account_id: account, display_name: 'Người dùng thử',
            expires_at: Date.now() / 1000 + 60, authenticated_at_ms: authenticatedAt });
        case '/predict':
          assert.equal(req.headers['x-iris-ml-key'], modelSecret);
          modelCalls++;
          return json({ prediction: 'setosa' });
        case '/rest/v1/rpc/iris_begin_login':
          attempts.set(body.p_state_hash, body.p_verifier);
          return json(null);
        case '/rest/v1/rpc/iris_take_login': {
          const verifier = attempts.get(body.p_state_hash) || null;
          attempts.delete(body.p_state_hash);
          return json(verifier);
        }
        case '/rest/v1/rpc/iris_open_session':
          assert.equal(body.p_account, account);
          sessions.set(body.p_token_hash, body.p_name);
          return json(null);
        case '/rest/v1/rpc/iris_session_user': {
          const name = sessions.get(body.p_token_hash);
          return json(name ? { id: resident, name, role } : null);
        }
        case '/rest/v1/rpc/iris_close_session':
          sessions.delete(body.p_token_hash);
          return json(null);
        case '/rest/v1/app_users':
          assert.equal(role, 'ADMIN');
          return json([]);
        case '/rest/v1/prediction_history':
        case '/rest/v1/experiment_history':
          if (req.method === 'GET') {
            assert.equal(url.searchParams.get('user_id'), role === 'USER' ? 'eq.' + resident : null);
            if (url.pathname.endsWith('/prediction_history')) {
              const filter = url.searchParams.get('or');
              if (!filter) return json(firstPage);
              assert.equal(filter, '(created_at.lt.' + recordDate + ',and(created_at.eq.' + recordDate
                + ',id.lt."' + firstPage.at(-1).id + '"))');
              return json([{ id: record, created_at: '2026-03-19T01:02:03+00:00' }]);
            }
            return json([]);
          }
          if (req.method === 'POST') {
            inserted = body;
            return json([{ id: record, ...body }]);
          }
          deletion = Object.fromEntries(url.searchParams);
          return res.writeHead(204).end();
        default:
          throw new Error('Unexpected mock request: ' + req.url);
      }
    } catch (error) {
      t.diagnostic(String(error));
      res.writeHead(500).end();
    }
  });
  const upstreamUrl = 'http://127.0.0.1:' + await listen(upstream);
  t.after(() => upstream.close());
  const portProbe = createServer();
  const port = await listen(portProbe);
  await new Promise(resolve => portProbe.close(resolve));
  const iris = 'http://127.0.0.1:' + port;
  Object.assign(process.env, {
    PORT: String(port),
    DA1_PUBLIC_ORIGIN: iris,
    IDENTITY_CENTER_URL: 'https://identity.example.invalid',
    DA1_IDENTITY_SECRET: identitySecret,
    IDENTITY_API_URL: upstreamUrl,
    IRIS_SUPABASE_URL: upstreamUrl,
    IRIS_SUPABASE_SERVICE_KEY: 'sb_secret_local_test',
    SVM_API_URL: upstreamUrl,
    IRIS_ML_SECRET: modelSecret,
  });
  const { server } = await import('../server.ts');
  t.after(() => server.close());
  const get = (path, options) => fetch(iris + path, options);
  const post = (path, body, cookie, origin = iris) => get(path, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: JSON.stringify(body),
  });
  assert.equal((await get('/auth/callback')).status, 200);
  assert.equal((await get('/auth/me')).status, 401);
  assert.equal((await get('/api/history')).status, 401);
  assert.equal((await post('/predict', {})).status, 401);
  assert.equal(modelCalls, 0);

  const launch = await get('/auth/launch', { redirect: 'manual' });
  assert.equal(launch.status, 303);
  const attemptCookie = launch.headers.getSetCookie()[0];
  assert.match(attemptCookie, /HttpOnly; SameSite=Lax/);
  const pending = attemptCookie.split(';')[0];
  const launchUrl = new URL(launch.headers.get('location'));
  assert.equal(launchUrl.hostname, 'identity.example.invalid');
  assert.equal(launchUrl.searchParams.get('app'), 'da1');
  assert.equal(launchUrl.searchParams.get('origin'), iris);
  assert.equal(launchUrl.searchParams.get('prompt'), null);
  const state = launchUrl.searchParams.get('state');
  challenge = launchUrl.searchParams.get('code_challenge');
  assert.equal((await post('/auth/exchange', { state, code }, pending, 'https://other.invalid')).status, 403);
  assert.equal((await post('/auth/exchange', { state: 'x'.repeat(43), code }, pending)).status, 401);
  const exchange = await post('/auth/exchange', { state, code }, pending);
  assert.equal(exchange.status, 204);
  const session = exchange.headers.getSetCookie().find(value => value.startsWith('iris_session='));
  assert.match(session, /HttpOnly; SameSite=Lax/);
  const cookie = session.split(';')[0];
  assert.equal((await post('/auth/exchange', { state, code }, pending)).status, 401);
  assert.equal(exchangeCalls, 1);

  const getSession = path => get(path, { headers: { Cookie: cookie } });
  assert.deepEqual(await (await getSession('/auth/me')).json(), { id: resident, name: 'Người dùng thử', role: 'USER' });
  const listing = await getSession('/api/history');
  assert.equal(listing.status, 200);
  const { predictions } = await listing.json();
  assert.equal(predictions.length, 501);
  assert.equal(predictions.at(-1).id, record);
  const prediction = {
    user_id: 'other-user', prediction: 'setosa', method: 'Nhập số liệu',
    sepal_length: 5.1, sepal_width: 3.5, petal_length: 1.4, petal_width: 0.2,
  };
  assert.equal((await post('/api/history/predictions', prediction, cookie)).status, 201);
  assert.equal(inserted.user_id, resident);
  assert.equal((await post('/predict', prediction, cookie)).status, 200);
  assert.equal(modelCalls, 1);
  const remove = path => get(path, { method: 'DELETE', headers: { Origin: iris, Cookie: cookie } });
  assert.equal((await remove('/api/history/predictions/' + record)).status, 204);
  assert.deepEqual(deletion, { user_id: 'eq.' + resident, id: 'eq.' + record });
  assert.equal((await remove('/api/history/admin/experiments')).status, 403);
  role = 'ADMIN';
  assert.equal((await remove('/api/history/admin/experiments')).status, 403);
  const logout = await post('/auth/logout', {}, cookie);
  assert.equal(logout.status, 204);
  assert.equal((await getSession('/auth/me')).status, 401);
  const reauthCookie = logout.headers.getSetCookie().find(value => value.startsWith('iris_reauth='));
  assert.match(reauthCookie, /HttpOnly; SameSite=Lax/);
  const mustReauth = reauthCookie.split(';')[0];
  const loginAgain = async () => {
    const result = await get('/auth/launch', { redirect: 'manual', headers: { Cookie: mustReauth } });
    assert.equal(result.status, 303);
    const redirect = new URL(result.headers.get('location'));
    assert.equal(redirect.searchParams.get('prompt'), 'login');
    challenge = redirect.searchParams.get('code_challenge');
    const attempt = result.headers.getSetCookie()[0].split(';')[0];
    return post('/auth/exchange', { state: redirect.searchParams.get('state'), code }, attempt + '; ' + mustReauth);
  };
  assert.equal((await loginAgain()).status, 401);
  authenticatedAt = Date.now();
  const freshExchange = await loginAgain();
  assert.equal(freshExchange.status, 204);
  role = 'USER';
  const renewed = freshExchange.headers.getSetCookie().map(v => v.split(';')[0]);
  const fresh = renewed.find(v => v.startsWith('iris_session='));
  const proof = renewed.find(v => v.startsWith('iris_access='));
  const readRole = async grant => (await (await get('/auth/me', {headers:{Cookie:fresh+'; '+grant}})).json()).role;
  assert.equal(await readRole(proof), 'ADMIN');
  assert.equal(await readRole(proof.replace('=10','=11')), 'USER');
  role = 'ADMIN';
  assert.equal(await readRole(''), 'USER');
  const privileged = { Cookie: fresh+'; '+proof, Origin: iris };
  assert.equal((await get('/api/history', {headers:privileged})).status, 200);
  assert.equal((await get('/api/history/admin/experiments', {method:'DELETE', headers:privileged})).status, 204);
  assert.deepEqual(deletion, { id: 'not.is.null' });
  assert.ok(freshExchange.headers.getSetCookie().some(value => value.startsWith('iris_reauth=;')));
});
