/** Runs rehearsal.mjs end to end against LOCAL fakes (an MQTT 3.1.1 broker, a Supabase token
 * endpoint and a Worker stand-in), to prove the script itself works before it meets production:
 *
 *   node --experimental-transform-types scripts/rehearsal-e2e-mock.mjs
 *
 * The stand-in signs with the Worker's own src/grants.ts + src/providers.ts. It is not the
 * Worker: it only mirrors the response shapes this script depends on. Nothing leaves localhost. */
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {generateKeyPairSync, randomBytes, randomUUID} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const {buildEnvelope, canonicalClaims} = await import('../src/grants.ts');
const {es256Signer} = await import('../src/providers.ts');
const {toBase64Url} = await import('../src/encoding.ts');

const TENANT = randomUUID();
const LOCKER = randomUUID();
const KEY_ID = 'access-lock-worker-v1';
const PASSWORD = 'mock-pw-1234';
const topics = {commands: `locks/${TENANT}/${LOCKER}/commands`, events: `locks/${TENANT}/${LOCKER}/events`, telemetry: `locks/${TENANT}/${LOCKER}/telemetry`};

// --- Minimal MQTT 3.1.1 broker ------------------------------------------------------------------

function startBroker({onPublish, realLockOnline = false}) {
  const clients = new Set();
  const encodeLength = n => {
    const out = [];
    do {
      let digit = n % 128;
      n = Math.floor(n / 128);
      if (n > 0) digit |= 0x80;
      out.push(digit);
    } while (n > 0);
    return Buffer.from(out);
  };
  const frame = (first, body) => Buffer.concat([Buffer.from([first]), encodeLength(body.length), body]);
  const deliver = (topic, payload) => {
    let count = 0;
    for (const client of clients) {
      const sub = client.subs.get(topic);
      if (sub === undefined) continue;
      const topicBuf = Buffer.from(topic);
      const head = Buffer.alloc(2);
      head.writeUInt16BE(topicBuf.length);
      if (sub >= 1) {
        const pid = Buffer.alloc(2);
        pid.writeUInt16BE((client.nextId = (client.nextId % 65535) + 1));
        client.socket.write(frame(0x32, Buffer.concat([head, topicBuf, pid, payload])));
      } else {
        client.socket.write(frame(0x30, Buffer.concat([head, topicBuf, payload])));
      }
      count += 1;
    }
    return count;
  };
  const server = net.createServer(socket => {
    const client = {socket, subs: new Map(), nextId: 0};
    clients.add(client);
    let buffer = Buffer.alloc(0);
    socket.on('close', () => clients.delete(client));
    socket.on('error', () => {});
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 2) return;
        let multiplier = 1, length = 0, i = 1, digit;
        do {
          if (i >= buffer.length) return;
          digit = buffer[i++];
          length += (digit & 127) * multiplier;
          multiplier *= 128;
        } while (digit & 128);
        if (buffer.length < i + length) return;
        const first = buffer[0];
        const body = buffer.subarray(i, i + length);
        buffer = buffer.subarray(i + length);
        const type = first >> 4;
        if (type === 1) socket.write(Buffer.from([0x20, 0x02, 0x00, 0x00]));
        else if (type === 8) {
          const pid = body.subarray(0, 2);
          const granted = [];
          for (let p = 2; p < body.length;) {
            const len = body.readUInt16BE(p);
            const topic = body.subarray(p + 2, p + 2 + len).toString();
            const qos = body[p + 2 + len];
            client.subs.set(topic, qos);
            granted.push(qos);
            p += 3 + len;
            if (realLockOnline && topic === topics.telemetry) {
              setTimeout(() => deliver(topics.telemetry, Buffer.from('{"event_type":"heartbeat","uptime_ms":1,"state":"locked"}')), 50);
            }
          }
          socket.write(frame(0x90, Buffer.concat([pid, Buffer.from(granted)])));
        } else if (type === 3) {
          const qos = (first >> 1) & 3;
          const len = body.readUInt16BE(0);
          const topic = body.subarray(2, 2 + len).toString();
          let p = 2 + len;
          if (qos > 0) {
            socket.write(Buffer.from([0x40, 0x02, body[p], body[p + 1]]));
            p += 2;
          }
          const payload = body.subarray(p);
          deliver(topic, payload);
          onPublish?.(topic, payload);
        } else if (type === 12) socket.write(Buffer.from([0xd0, 0x00]));
        else if (type === 14) socket.end();
      }
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port,
    subscribers: topic => [...clients].filter(client => client.subs.has(topic)).length,
    publish: (topic, payload) => deliver(topic, Buffer.from(payload)),
    close: () => { for (const client of clients) client.socket.destroy(); server.close(); },
  })));
}

// --- Worker stand-in -------------------------------------------------------------------------------

async function startFakes({signKey, webhook = true, realLockOnline = false}) {
  const signer = await es256Signer(signKey.privateKey.export({type: 'pkcs8', format: 'der'}).toString('base64'), KEY_ID);
  const users = {admin: {id: randomUUID()}, a: {id: randomUUID(), name: 'Person A'}, b: {id: randomUUID(), name: 'Person B'}};
  const emails = {'admin@example.com': 'admin', 'person-a@example.com': 'a', 'person-b@example.com': 'b'};
  const devices = new Map(); // id -> {user, status}
  const sessions = new Map(); // id -> {who, ble, requestId}
  const state = {request: null, otp: '', attempts: 0, grants: [], log: []};
  let broker;
  broker = await startBroker({
    realLockOnline,
    onPublish(topic, payload) {
      if (topic !== topics.events || !webhook) return;
      const event = JSON.parse(payload.toString());
      const request = state.request;
      if (!request || event.grant_id !== request.grantId) return;
      if (event.event_type === 'unlock_grant_accepted' && request.status === 'token_issued') request.status = 'actuated';
      if (event.event_type === 'unlock_grant_rejected') request.status = 'aborted';
    },
  });
  const view = () => {
    const r = state.request;
    return {
      id: r.id, locker: LOCKER, status: r.status, requester: users.a.id, second_party: users.b.id,
      otp_challenge_id: r.status === 'pending_review' ? null : r.challengeId, otp_delivery_status: r.status === 'pending_review' ? null : 'delivered',
      grant_id: ['token_issued', 'actuated'].includes(r.status) ? r.grantId : null, expires_at: new Date(Date.now() + 600_000).toISOString(),
    };
  };
  const send = (res, status, body) => {
    res.writeHead(status, {'Content-Type': 'application/json'});
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const who = req => {
    const token = (req.headers.authorization ?? '').replace('Bearer ', '');
    const match = /^tok-(admin|a|b)$/.exec(token);
    return match?.[1] ?? null;
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    const body = text ? JSON.parse(text) : {};
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    const route = `${req.method} ${path}`;
    const me = who(req);
    state.log.push(route.replace(/[0-9a-f-]{36}/g, ':id'));

    if (path === '/auth/v1/token') {
      const key = emails[body.email];
      if (!key || body.password !== PASSWORD || req.headers.apikey !== 'pub-key-1234') return send(res, 400, {error_description: 'Invalid login credentials'});
      return send(res, 200, {access_token: `tok-${key}`});
    }
    if (route === 'GET /healthz') return send(res, 200, {status: 'ok', service: 'access-lock-api'});
    if (!me) return send(res, 401, {detail: 'a signed-in user session is required', error_code: 'not_authenticated'});

    if (route === 'GET /api/v1/auth/me') return send(res, 200, {authenticated: true, mfa: false, memberships: [{tenant_id: TENANT, tenant_name: 'Demo', role: 'admin'}]});
    if (route === 'GET /api/v1/admin/lockers') return send(res, 200, [{id: LOCKER, name: 'Locker 1', status: 'online'}]);
    if (route === 'GET /api/v1/admin/devices') {
      return send(res, 200, [...devices].map(([id, d]) => ({id, user: users[d.who].id, user_name: users[d.who].name ?? 'x', status: d.status})));
    }
    let m;
    if (route === 'POST /api/v1/mobile/devices/register') {
      let existing = [...devices].find(([, d]) => d.who === me);
      if (!existing) {
        const id = randomUUID();
        devices.set(id, {who: me, status: 'pending'});
        existing = [id, devices.get(id)];
      }
      return send(res, existing[1].status === 'active' ? 200 : 202, {device_id: existing[0], status: existing[1].status});
    }
    if ((m = /^\/api\/v1\/admin\/devices\/([^/]+)\/approve$/.exec(path)) && req.method === 'POST') {
      devices.get(m[1]).status = 'active';
      return send(res, 200, {id: m[1], status: 'active'});
    }
    if ((m = /^\/api\/v1\/mobile\/devices\/([^/]+)\/enrollment-status$/.exec(path))) {
      const d = devices.get(m[1]);
      return d && d.who === me ? send(res, 200, {device_id: m[1], status: d.status}) : send(res, 404, {detail: 'device enrollment not found'});
    }
    const device = devices.get(req.headers['x-device-id'] ?? '');
    const needDevice = path.startsWith('/api/v1/mobile/') && !path.includes('/devices/');
    if (needDevice && !(device && device.who === me && device.status === 'active')) {
      return send(res, 403, {detail: 'active enrolled mobile identity and device are required', error_code: 'device_not_active'});
    }
    if (route === 'GET /api/v1/mobile/eligible-second-parties') return send(res, 200, [{id: users.b.id, display_name: 'Person B'}]);
    if (route === 'POST /api/v1/mobile/locker-presence-sessions' || route === 'POST /api/v1/mobile/presence-sessions') {
      const id = randomUUID();
      sessions.set(id, {who: me, ble: body.ble_session_id, requestId: body.request_id ?? null});
      return send(res, 201, {session_id: id});
    }
    if ((m = /^\/api\/v1\/mobile\/presence-sessions\/([^/]+)\/heartbeat$/.exec(path))) {
      return sessions.has(m[1]) ? send(res, 200, {session_id: m[1]}) : send(res, 404, {detail: 'presence session not found'});
    }
    if ((m = /^\/api\/v1\/mobile\/presence-sessions\/([^/]+)$/.exec(path)) && req.method === 'DELETE') {
      sessions.delete(m[1]);
      return send(res, 204);
    }
    if (route === 'POST /api/v1/mobile/unlock-requests') {
      if (state.request && ['pending_review', 'approved_waiting_second_party', 'presence_verifying', 'token_issued'].includes(state.request.status)) {
        return send(res, 409, {detail: 'another unlock request is already in progress', error_code: 'locker_busy'});
      }
      state.request = {id: randomUUID(), status: 'pending_review', challengeId: randomUUID(), grantId: null};
      const presenceId = randomUUID();
      sessions.set(presenceId, {who: 'a', ble: body.ble_session_id, requestId: state.request.id});
      return send(res, 201, {...view(), presence_session_id: presenceId});
    }
    if ((m = /^\/api\/v1\/admin\/unlock-requests\/([^/]+)(\/approve|\/reject)?$/.exec(path))) {
      if (m[2] === '/approve') {
        state.request.status = 'approved_waiting_second_party';
        state.otp = String(Math.floor(Math.random() * 1e6)).padStart(6, '0');
        state.attempts = 0;
      } else if (m[2] === '/reject') state.request.status = 'rejected';
      return send(res, 200, view());
    }
    if ((m = /^\/api\/v1\/mobile\/unlock-requests\/([^/]+)$/.exec(path))) return send(res, 200, {...view(), presence: {}});
    if ((m = /^\/api\/v1\/mobile\/otp-challenges\/([^/]+)$/.exec(path))) {
      return send(res, 200, {challenge_id: m[1], request_id: state.request.id, otp: state.otp, attempts_remaining: 2 - state.attempts});
    }
    if ((m = /^\/api\/v1\/mobile\/otp-challenges\/([^/]+)\/verify$/.exec(path))) {
      if (body.otp !== state.otp) {
        state.attempts += 1;
        return send(res, 400, {verified: false, request: view(), attempts_remaining: 2 - state.attempts, error_code: 'otp_invalid'});
      }
      const bles = ['a', 'b'].map(key => [...sessions.values()].filter(s => s.who === key && s.requestId === state.request.id).at(-1)?.ble);
      const issuedAt = Math.floor(Date.now() / 1000);
      const claims = {
        grant_id: randomUUID(), request_id: state.request.id, tenant_id: TENANT, locker_id: LOCKER, required_presence_ids: bles,
        issued_at: issuedAt, expires_at: issuedAt + 45, key_id: signer.keyId, nonce: toBase64Url(randomBytes(24)),
      };
      const envelope = buildEnvelope(claims, await signer.sign(canonicalClaims(claims)));
      if (broker.subscribers(topics.commands) === 0) {
        return send(res, 503, {detail: 'The signed unlock grant could not be delivered to the locker', error_code: 'grant_delivery_failed'});
      }
      state.request.grantId = claims.grant_id;
      state.request.status = 'token_issued';
      state.grants.push(claims.grant_id);
      broker.publish(topics.commands, envelope);
      return send(res, 200, {verified: true, request: view(), attempts_remaining: 2 - state.attempts});
    }
    return send(res, 404, {detail: 'Not found.'});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {port: server.address().port, brokerPort: broker.port, state, close: () => { server.close(); broker.close(); }};
}

// --- Scenarios ---------------------------------------------------------------------------------------

function headerFor(publicKey, dir) {
  const jwk = publicKey.export({format: 'jwk'});
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
  const pem = publicKey.export({type: 'spki', format: 'pem'}).trimEnd().split('\n').map(line => `"${line}\\n"`).join('\\\n');
  const text = [
    `#define DEMO_MQTT_URI "mqtts://unused.invalid:8883"`, `#define DEMO_MQTT_USERNAME "mockuser"`,
    `#define DEMO_TENANT_ID "${TENANT}"`, `#define DEMO_LOCKER_ID "${LOCKER}"`, `#define DEMO_SIGNING_KEY_ID "${KEY_ID}"`,
    `static const uint8_t DEMO_SIGNING_PUBLIC_KEY[] = { ${[...point].map(b => `0x${b.toString(16).padStart(2, '0')}`).join(',')} };`,
    `#define DEMO_SIGNING_PUBLIC_KEY_PEM ${pem}`, '',
  ].join('\n');
  const path = join(dir, 'demo_device_config.h');
  return writeFile(path, text).then(() => path);
}

function runRehearsal(env, extraArgs = ['--allow-real-lock']) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./rehearsal.mjs', import.meta.url)), '--ascii', ...extraArgs], {
      env: {...process.env, NO_COLOR: '1', ...env}, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => (output += chunk));
    child.stderr.on('data', chunk => (output += chunk));
    child.on('close', code => resolve({code, output}));
  });
}

async function scenario(name, options, expectations) {
  const dir = await mkdtemp(join(tmpdir(), 'rehearsal-mock-'));
  const lockKey = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  const signKey = options.signWithOtherKey ? generateKeyPairSync('ec', {namedCurve: 'prime256v1'}) : lockKey;
  const fakes = await startFakes({signKey, webhook: options.webhook ?? true, realLockOnline: options.realLockOnline ?? false});
  try {
    const header = await headerFor(lockKey.publicKey, dir);
    const result = await runRehearsal({
      WORKER_URL: `http://127.0.0.1:${fakes.port}`, SUPABASE_URL: `http://127.0.0.1:${fakes.port}`, SUPABASE_PUBLISHABLE_KEY: 'pub-key-1234',
      REHEARSAL_PASSWORD: options.password ?? PASSWORD, MQTT_URL: `mqtt://127.0.0.1:${fakes.brokerPort}`, MQTT_USERNAME: 'mockuser',
      MQTT_PASSWORD: 'mock-mqtt-secret', REHEARSAL_DEVICE_HEADER: header, REHEARSAL_POLL_TIMEOUT_MS: '3000',
    }, options.args);
    if (process.env.E2E_SHOW) console.log(`\n--- ${name}\n${result.output}`);
    expectations(result, fakes);
    for (const secret of [PASSWORD, 'mock-mqtt-secret', 'pub-key-1234']) {
      assert.ok(!result.output.includes(secret), `output leaked a secret in scenario "${name}"`);
    }
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}\n${error.stack}`);
    process.exitCode = 1;
  } finally {
    fakes.close();
    await rm(dir, {recursive: true, force: true});
  }
}

await scenario('happy path: PASS banner, one grant, wrong OTP and busy checks pass', {}, ({code, output}, fakes) => {
  assert.equal(code, 0, output);
  assert.match(output, /PASS: the full unlock flow reached "actuated"/);
  assert.match(output, /\[ OK \] Negative: a second request .*409 locker_busy|\[ OK \] Negative: a second request/);
  assert.match(output, /\[ OK \] Negative: a wrong OTP is rejected/);
  assert.match(output, /accepted \(\d+ bytes, QoS 1\)/);
  assert.equal(fakes.state.grants.length, 1);
  assert.equal(fakes.state.request.status, 'actuated');
  assert.ok(!output.includes('[FAIL]'), output);
});

await scenario('Worker signs with a key the lock does not trust: FAIL with a bad_signature explanation', {signWithOtherKey: true}, ({code, output}) => {
  assert.equal(code, 1, output);
  assert.match(output, /FAIL/);
  assert.match(output, /the lock rejected the grant: bad_signature/);
  assert.match(output, /setup-grant-key\.mjs/);
});

await scenario('EMQX rule/webhook not forwarding events: FAIL naming the rule checks', {webhook: false}, ({code, output}) => {
  assert.equal(code, 1, output);
  assert.match(output, /still "token_issued"/);
  assert.match(output, /Data Integration rule/);
});

await scenario('real lock online (heartbeat heard): aborts before any request is created', {realLockOnline: true, args: ['--i-know-the-real-lock-is-off']}, ({code, output}, fakes) => {
  assert.equal(code, 1, output);
  assert.match(output, /the real lock is online/);
  assert.equal(fakes.state.request, null, 'no request may be created when the real lock is online');
  assert.equal(fakes.state.grants.length, 0);
});

await scenario('wrong account password: FAIL at sign-in with a clear cause', {password: 'not-the-password'}, ({code, output}) => {
  assert.equal(code, 1, output);
  assert.match(output, /Sign in admin/);
  assert.match(output, /Wrong email or password/);
});

await scenario('no acknowledgement flag: refuses to run and shows the warning', {args: []}, ({code, output}, fakes) => {
  assert.equal(code, 2, output);
  assert.match(output, /real lock must be OFF/);
  assert.equal(fakes.state.log.length, 0, 'nothing may be contacted without the flag');
});

console.log(process.exitCode ? '\nE2E mock: FAILED' : '\nE2E mock: all scenarios passed');
