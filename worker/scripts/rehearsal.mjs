/** Full dry run of the demo with no phones and no hardware, against the DEPLOYED Worker.
 *
 *   node scripts/rehearsal.mjs --i-know-the-real-lock-is-off
 *
 * Acts as the admin dashboard, Person A's app, Person B's app and THE LOCK (an MQTT client that
 * verifies the grant exactly like src/grant_verifier.c and reports the result on the events
 * topic). See rehearsal.README.md. Read-only on the firmware header; secrets are never printed. */
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {Writable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {
  LockVerifier, REJECTION_HINTS, TELEMETRY_INTERVAL_MS, deviceFingerprint, describeUrl, eventForOutcome, explainHttpFailure,
  keyFingerprint, lockTopics, parseDeviceHeader, parseDotEnv, wranglerVar, wrongOtp,
} from './rehearsal-lib.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HEADER_PATH = process.env.REHEARSAL_DEVICE_HEADER || `${ROOT}include/demo_device_config.h`; // override: used by the mock end-to-end test
const POLL_TIMEOUT_MS = Number(process.env.REHEARSAL_POLL_TIMEOUT_MS) || 25_000;
const DASHBOARD_ENV = `${ROOT}dashboard/.env.local`;
const WRANGLER_PATH = `${ROOT}worker/wrangler.jsonc`;

const args = new Set(process.argv.slice(2));
const COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
// Legacy Windows consoles (cmd, old PowerShell windows) garble check marks; Windows Terminal and VS Code are fine.
const ASCII = args.has('--ascii') || (process.platform === 'win32' && !process.env.WT_SESSION && !process.env.TERM_PROGRAM);
const paint = (code, text) => (COLOR ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = text => paint('1', text);
const green = text => paint('32', text);
const red = text => paint('31;1', text);
const yellow = text => paint('33', text);
const dim = text => paint('2', text);
const OK = ASCII ? '[ OK ]' : '✔';
const BAD = ASCII ? '[FAIL]' : '✘';
const WARN = ASCII ? '[WARN]' : '!';

const USAGE = `${bold('rehearsal.mjs')}: full dry run of the unlock demo with no phones and no hardware

${red('*** WARNING: the real lock must be OFF (unplugged, or not on Wi-Fi) while this runs. ***')}
${bold('This script plays the lock and the Worker publishes a real signed grant to the lock\'s command')}
${bold('topic. A powered-on lock that is subscribed to it would receive that grant and fire its relay.')}

Usage (from worker/):
  node scripts/rehearsal.mjs --i-know-the-real-lock-is-off

Flags:
  --i-know-the-real-lock-is-off  Required acknowledgement that the real lock is powered down.
                                 (As a second safety net the script listens for the real lock's
                                 30 s heartbeat and stops before the grant is sent if it hears one.)
  --allow-real-lock              Run even if the real lock is online. It WILL receive the grant.
  --ascii                        Plain [ OK ]/[FAIL] marks instead of check marks.
  --help                         This text.

Environment (secrets are prompted for, with echo off, when unset; never pass them as arguments):
  WORKER_URL                        https://access-lock-api.<account>.workers.dev
  SUPABASE_URL                      or NEXT_PUBLIC_SUPABASE_URL (falls back to dashboard/.env.local)
  SUPABASE_PUBLISHABLE_KEY          or NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY (same fallback)
  REHEARSAL_PASSWORD                one password for all three accounts, or individually:
  REHEARSAL_ADMIN_PASSWORD, REHEARSAL_PERSON_A_PASSWORD, REHEARSAL_PERSON_B_PASSWORD
  REHEARSAL_ADMIN_EMAIL / REHEARSAL_PERSON_A_EMAIL / REHEARSAL_PERSON_B_EMAIL
                                    default admin@example.com / person-a@example.com / person-b@example.com
  MQTT_URL, MQTT_USERNAME           default from include/demo_device_config.h
  MQTT_PASSWORD                     the EMQX password for that user (never read from the header)
`;

// --- Prompts -------------------------------------------------------------------------------------

let prompter = null;
let muted = false;

function ask(question, {hidden = false} = {}) {
  if (!process.stdin.isTTY) {
    throw new Error(`${question.trim()} is not set and there is no terminal to ask on. Set the environment variable.`);
  }
  if (!prompter) {
    const output = new Writable({
      write(chunk, encoding, done) {
        if (!muted) process.stdout.write(chunk, encoding);
        done();
      },
    });
    prompter = createInterface({input: process.stdin, output, terminal: true});
  }
  return new Promise(resolve => {
    prompter.question(question, answer => {
      muted = false;
      if (hidden) process.stdout.write('\n');
      resolve(answer.trim());
    });
    muted = hidden;
  });
}

function closePrompts() {
  prompter?.close();
  prompter = null;
}

// --- Configuration -------------------------------------------------------------------------------

async function readOptional(path) {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

async function resolveConfig(device) {
  const env = process.env;
  const dashboardText = await readOptional(DASHBOARD_ENV);
  const dashboard = dashboardText ? parseDotEnv(dashboardText) : {};
  const wranglerText = await readOptional(WRANGLER_PATH);

  const pick = (...values) => values.find(value => typeof value === 'string' && value.trim() !== '')?.trim();
  const workerUrl = (pick(env.WORKER_URL) ?? await ask('Worker URL (https://...): ')).replace(/\/+$/, '');
  const supabaseUrl = (pick(env.SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_URL, dashboard.NEXT_PUBLIC_SUPABASE_URL,
    wranglerText ? wranglerVar(wranglerText, 'SUPABASE_URL') : null) ?? await ask('Supabase URL: ')).replace(/\/+$/, '');
  const supabaseKey = pick(env.SUPABASE_PUBLISHABLE_KEY, env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
    dashboard.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY) ?? await ask('Supabase publishable key (hidden): ', {hidden: true});

  const accounts = {
    admin: {label: 'admin', email: pick(env.REHEARSAL_ADMIN_EMAIL) ?? 'admin@example.com'},
    a: {label: 'Person A', email: pick(env.REHEARSAL_PERSON_A_EMAIL) ?? 'person-a@example.com'},
    b: {label: 'Person B', email: pick(env.REHEARSAL_PERSON_B_EMAIL) ?? 'person-b@example.com'},
  };
  const shared = pick(env.REHEARSAL_PASSWORD);
  accounts.admin.password = pick(env.REHEARSAL_ADMIN_PASSWORD) ?? shared;
  accounts.a.password = pick(env.REHEARSAL_PERSON_A_PASSWORD) ?? shared;
  accounts.b.password = pick(env.REHEARSAL_PERSON_B_PASSWORD) ?? shared;
  let previous = null;
  for (const account of [accounts.admin, accounts.a, accounts.b]) {
    if (!account.password) {
      const reuse = previous ? ' (Enter = same as the previous one)' : '';
      account.password = await ask(`Password for ${account.email}${reuse} (hidden): `, {hidden: true}) || previous;
      if (!account.password) throw new Error(`no password for ${account.email}`);
    }
    previous = account.password;
  }

  const mqttUrl = pick(env.MQTT_URL) ?? device.mqttUri;
  const mqttUsername = pick(env.MQTT_USERNAME) ?? device.mqttUsername ?? '';
  const mqttPassword = pick(env.MQTT_PASSWORD) ?? await ask(`MQTT password for ${mqttUsername || 'the broker user'} (hidden): `, {hidden: true});
  closePrompts();
  for (const account of Object.values(accounts)) secrets.push(account.password);
  secrets.push(supabaseKey, mqttPassword);
  secrets.splice(0, secrets.length, ...secrets.filter(secret => typeof secret === 'string' && secret.length >= 4));

  if (!/^https:\/\//.test(workerUrl) && !/^http:\/\/(127\.0\.0\.1|localhost)/.test(workerUrl)) throw new Error('WORKER_URL must start with https://');
  if (!/^https?:\/\//.test(supabaseUrl)) throw new Error('SUPABASE_URL must start with https://');
  if (!mqttUrl) throw new Error('no MQTT_URL and none in include/demo_device_config.h');
  return {workerUrl, supabaseUrl, supabaseKey, accounts, mqttUrl, mqttUsername, mqttPassword, wranglerText};
}

// --- Reporting -----------------------------------------------------------------------------------

const results = [];
const t0 = performance.now();
const elapsed = () => `${Math.round(performance.now() - t0)} ms`;
class Abort extends Error {}

/** A failed expectation inside a step: `cause` says what is probably wrong. */
class StepFailure extends Error {
  constructor(message, cause = '') {
    super(message);
    this.cause = cause;
  }
}

function indent(text) {
  return text.split('\n').map(line => `      ${line}`).join('\n');
}

/** Runs one rehearsal step: prints ✔/✘ with timing. A fatal failure stops the run. */
async function step(title, fn, {fatal = true} = {}) {
  const started = performance.now();
  try {
    const note = await fn();
    const ms = Math.round(performance.now() - started);
    results.push({title, ok: true});
    console.log(`  ${green(OK)} ${title}${note ? dim(` : ${note}`) : ''} ${dim(`(${ms} ms)`)}`);
    return note;
  } catch (error) {
    const ms = Math.round(performance.now() - started);
    results.push({title, ok: false});
    const failure = error instanceof StepFailure ? error : new StepFailure(error instanceof Error ? error.message : String(error));
    console.log(`  ${red(BAD)} ${bold(title)} ${dim(`(${ms} ms)`)}`);
    console.log(indent(`what happened: ${failure.message}`));
    if (failure.cause) console.log(indent(`likely cause:  ${failure.cause}`));
    if (fatal) throw new Abort(title);
    return null;
  }
}

/** Throws a StepFailure unless the response status is in `expected`. */
function expectStatus(res, expected, {code, causeFor} = {}) {
  const detail = res.data?.detail;
  const errorCode = res.data?.error_code;
  if (expected.includes(res.status) && (!code || errorCode === code)) return res;
  const got = res.status === 0 ? `no answer (${res.networkError})` : `HTTP ${res.status}${errorCode ? ` error_code=${errorCode}` : ''}${detail ? ` : ${detail}` : ''}`;
  const want = `expected HTTP ${expected.join('/')}${code ? ` with error_code=${code}` : ''}`;
  const snippet = res.status !== 0 && !res.data && res.text ? ` (non-JSON body: ${res.text.slice(0, 80).replace(/\s+/g, ' ')})` : '';
  throw new StepFailure(`${got}${snippet} (${want})`, causeFor?.(res) ?? explainHttpFailure({status: res.status, code: errorCode, detail}));
}

// --- HTTP ----------------------------------------------------------------------------------------

function makeApi(workerUrl) {
  return async function api(method, path, {token, deviceId, tenantId, body, timeoutMs = 30_000} = {}) {
    const headers = {Accept: 'application/json'};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (deviceId) headers['X-Device-ID'] = deviceId;
    if (tenantId) headers['X-Tenant-ID'] = tenantId;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const started = performance.now();
    try {
      const response = await fetch(`${workerUrl}${path}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs), redirect: 'manual',
      });
      const text = await response.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch { /* non-JSON error page */ }
      return {status: response.status, data, text, ms: Math.round(performance.now() - started), serverDate: response.headers.get('date')};
    } catch (error) {
      const reason = error?.cause?.code ?? error?.name ?? 'error';
      return {status: 0, data: null, text: '', ms: Math.round(performance.now() - started), networkError: reason};
    }
  };
}

async function signIn(config, account) {
  let response;
  try {
    response = await fetch(`${config.supabaseUrl}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: {apikey: config.supabaseKey, 'Content-Type': 'application/json'},
      body: JSON.stringify({email: account.email, password: account.password}),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new StepFailure(`no answer from Supabase (${error?.cause?.code ?? error?.name})`, 'Check SUPABASE_URL and your internet connection.');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    const message = data.error_description ?? data.msg ?? data.message ?? `HTTP ${response.status}`;
    const cause = response.status === 400
      ? 'Wrong email or password, or the email is not confirmed. Check the account in Supabase Auth.'
      : /api key|apikey/i.test(String(message)) || response.status === 401
        ? 'The publishable key is wrong or belongs to another project.'
        : 'Supabase refused the sign-in; check the project is not paused.';
    throw new StepFailure(`sign-in refused: ${message}`, cause);
  }
  return data.access_token;
}

// --- The lock ------------------------------------------------------------------------------------

async function startLock(config, topics, verifier) {
  const {default: mqtt} = await import('mqtt');
  const clientId = `rehearsal-lock-${randomBytes(4).toString('hex')}`;
  const lock = {
    clientId,
    commands: [],
    telemetrySeen: 0,
    telemetryDenied: false,
    watchStartedAt: 0,
    client: null,
  };
  const client = await mqtt.connectAsync(config.mqttUrl, {
    clientId,
    username: config.mqttUsername || undefined,
    password: config.mqttPassword || undefined,
    clean: true,
    protocolVersion: 4,
    keepalive: 30,
    connectTimeout: 15_000,
    reconnectPeriod: 0,
  }, false);
  client.options.reconnectPeriod = 2000;
  client.on('error', () => {}); // a dropped connection shows up as a missing command, not a crash
  lock.client = client;

  client.on('message', (topic, payload, packet) => {
    if (topic === topics.telemetry) {
      lock.telemetrySeen += 1;
      return;
    }
    if (topic !== topics.commands) return;
    const outcome = verifier.verify(payload, Math.floor(Date.now() / 1000));
    const record = {
      at: performance.now(), bytes: payload.length, qos: packet.qos, retain: packet.retain, dup: packet.dup,
      outcome, eventPublished: null, eventError: null,
    };
    lock.commands.push(record);
    // The firmware actuates (here: pretends to) before it reports.
    const body = eventForOutcome(outcome);
    client.publish(topics.events, body, {qos: 1, retain: false}, error => {
      record.eventPublished = !error;
      record.eventError = error ? (error.message ?? 'publish failed') : null;
      record.eventAt = performance.now();
    });
  });

  const granted = await client.subscribeAsync(topics.commands, {qos: 1});
  const commandGrant = granted.find(entry => entry.topic === topics.commands);
  if (!commandGrant || commandGrant.qos === 128 || commandGrant.qos > 2) {
    throw new StepFailure('the broker refused the subscription to the lock\'s commands topic',
      `The broker's authorization rules do not let user "${config.mqttUsername}" subscribe to ${topics.commands}. Fix the EMQX ACL (the real lock needs it too).`);
  }
  try {
    const telemetry = await client.subscribeAsync(topics.telemetry, {qos: 0});
    lock.telemetryDenied = telemetry.some(entry => entry.qos === 128);
  } catch {
    lock.telemetryDenied = true;
  }
  lock.watchStartedAt = performance.now();
  return lock;
}

function mqttFailureCause(error, config) {
  const text = `${error?.code ?? ''} ${error?.message ?? ''}`;
  if (/not authorized|bad user|connack|identifier rejected/i.test(text)) {
    return `The broker refused the login for user "${config.mqttUsername}": check MQTT_USERNAME/MQTT_PASSWORD (EMQX Access Control > Authentication).`;
  }
  if (/ENOTFOUND|EAI_AGAIN/i.test(text)) return 'The broker host name does not resolve: check MQTT_URL.';
  if (/ECONNREFUSED|ETIMEDOUT|timeout/i.test(text)) return 'The broker is unreachable: wrong port, a firewall blocking 8883, or the EMQX deployment is stopped.';
  if (/cert|SSL|TLS|self.signed|unable to verify/i.test(text)) return 'TLS verification failed: the broker certificate is not trusted by this machine (corporate proxy?).';
  return 'Check MQTT_URL (mqtts://host:8883), the credentials and that the EMQX deployment is running.';
}

async function waitFor(predicate, timeoutMs, intervalMs = 100) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (performance.now() >= deadline) return null;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const secrets = [];
/** Error text from libraries can echo connection details; strip every secret we hold. */
const redact = text => secrets.reduce((result, secret) => result.split(secret).join('***'), String(text));

// --- The rehearsal -------------------------------------------------------------------------------

async function main() {
  if (args.has('--help') || args.has('-h')) {
    console.log(USAGE);
    return 0;
  }
  const acknowledged = args.has('--i-know-the-real-lock-is-off');
  const allowReal = args.has('--allow-real-lock');
  if (!acknowledged && !allowReal) {
    console.log(USAGE);
    console.log(red('Refusing to run without --i-know-the-real-lock-is-off (or --allow-real-lock).'));
    return 2;
  }

  console.log(bold('\nAccess Lock demo rehearsal'));
  const headerText = await readOptional(HEADER_PATH);
  if (!headerText) {
    console.log(red(`include/demo_device_config.h not found at ${HEADER_PATH}`));
    return 2;
  }
  const device = parseDeviceHeader(headerText);
  const config = await resolveConfig(device);
  const topics = lockTopics(device.tenantId, device.lockerId);
  const bleA = randomBytes(8).toString('hex');
  const bleB = randomBytes(8).toString('hex');
  const verifier = new LockVerifier({
    tenantId: device.tenantId, lockerId: device.lockerId, keyId: device.keyId, publicKey: device.publicKey, sessions: [bleA, bleB],
  });

  console.log(dim(`  worker   ${config.workerUrl}`));
  console.log(dim(`  broker   ${describeUrl(config.mqttUrl)} as "${config.mqttUsername}"`));
  console.log(dim(`  lock     key_id ${device.keyId}, public key ${keyFingerprint(device.publicKey)}..., tenant ${device.tenantId.slice(0, 8)}..., locker ${device.lockerId.slice(0, 8)}...`));
  for (const warning of device.warnings) console.log(`  ${yellow(WARN)} ${warning}`);
  const workerKeyId = config.wranglerText ? wranglerVar(config.wranglerText, 'GRANT_SIGNING_KEY_ID') : null;
  if (workerKeyId && workerKeyId !== device.keyId) {
    console.log(`  ${yellow(WARN)} wrangler.jsonc GRANT_SIGNING_KEY_ID is "${workerKeyId}" but the firmware header has "${device.keyId}": the lock will answer wrong_device until setup-grant-key.mjs has been run.`);
  }
  console.log('');

  const api = makeApi(config.workerUrl);
  const tokens = {};
  const devices = {};
  const state = {tenantId: device.tenantId, requestId: null, challengeId: null, sessions: [], cleanupRequest: false, lock: null};

  const cleanup = async () => {
    if (state.requestId && state.cleanupRequest && tokens.admin) {
      const res = await api('POST', `/api/v1/admin/unlock-requests/${state.requestId}/reject`, {
        token: tokens.admin, tenantId: state.tenantId, body: {reason: 'rehearsal cleanup'},
      });
      if (res.status === 200) console.log(dim('  cleanup: the unfinished request was rejected, the locker is free again'));
    }
    for (const {who, id} of state.sessions) {
      if (tokens[who] && devices[who]) await api('DELETE', `/api/v1/mobile/presence-sessions/${id}`, {token: tokens[who], deviceId: devices[who]});
    }
    if (state.lock?.client) await state.lock.client.endAsync(true).catch(() => {});
  };
  process.once('SIGINT', () => {
    console.log(red('\ninterrupted'));
    cleanup().finally(() => process.exit(130));
  });

  let aborted = false;
  let outcomeNote = '';
  try {
    // 1. Worker and clock.
    await step('Worker reachable: GET /healthz', async () => {
      const res = expectStatus(await api('GET', '/healthz'), [200]);
      const skew = res.serverDate ? Math.round((Date.now() - Date.parse(res.serverDate)) / 1000) : 0;
      if (Math.abs(skew) > 20) {
        throw new StepFailure(`this PC's clock differs from the Worker's by about ${skew} s`,
          'The simulated lock judges grant expiry with this PC\'s clock (the real lock uses NTP). Sync the PC clock first, otherwise the lock reports "expired".');
      }
      return `service ${res.data?.service ?? '?'}, clock offset ${skew} s`;
    });

    // 2. The lock connects.
    await step(`Lock simulator connects to the broker (client id rehearsal-lock-..., not "lock-demo")`, async () => {
      try {
        state.lock = await startLock(config, topics, verifier);
      } catch (error) {
        if (error instanceof StepFailure) throw error;
        throw new StepFailure(redact(error?.message ?? error), mqttFailureCause(error, config));
      }
      return `subscribed to ${topics.commands} (QoS 1)${state.lock.telemetryDenied ? ', telemetry watch unavailable' : ''}`;
    });

    // 3. Sign-ins.
    for (const key of ['admin', 'a', 'b']) {
      await step(`Sign in ${config.accounts[key].label} (${config.accounts[key].email}) via Supabase`, async () => {
        tokens[key] = await signIn(config, config.accounts[key]);
      });
    }

    // 4. Admin context (first database round trip: Hyperdrive + Supabase).
    await step('Admin: GET /auth/me, membership in the lock\'s tenant (first database call)', async () => {
      const res = expectStatus(await api('GET', '/api/v1/auth/me', {token: tokens.admin}), [200]);
      if (!res.data?.authenticated) throw new StepFailure('the Worker did not accept the admin token', explainHttpFailure({status: 401, code: 'not_authenticated'}));
      const memberships = res.data.memberships ?? [];
      const member = memberships.find(m => m.tenant_id === device.tenantId);
      if (!member) {
        throw new StepFailure(`the admin belongs to ${memberships.length} tenant(s) and none is ${device.tenantId}`,
          'The tenant in include/demo_device_config.h is not the one the admin works in; the firmware and the database disagree about the tenant.');
      }
      if (!['owner', 'admin'].includes(member.role)) throw new StepFailure(`admin role is "${member.role}"`, explainHttpFailure({status: 403, code: 'role_not_allowed'}));
      return `${member.tenant_name}, role ${member.role}${res.data.mfa ? ', aal2' : ''}`;
    });

    await step('Admin: the lock\'s locker exists in the database', async () => {
      const res = expectStatus(await api('GET', '/api/v1/admin/lockers', {token: tokens.admin, tenantId: state.tenantId}), [200]);
      const locker = (res.data ?? []).find(item => item.id === device.lockerId);
      if (!locker) {
        throw new StepFailure(`locker ${device.lockerId} is not among the tenant's ${res.data?.length ?? 0} locker(s)`,
          'DEMO_LOCKER_ID in the firmware header is not the locker row in Supabase (re-seeded database?). The grant would name a locker the lock does not own.');
      }
      return `${locker.name} (${locker.status})`;
    });

    // 5. Devices.
    let adminDevices = [];
    const ensureDevice = async key => {
      const account = config.accounts[key];
      await step(`${account.label}: register or reuse an admin-approved device`, async () => {
        const reg = await api('POST', '/api/v1/mobile/devices/register', {
          token: tokens[key], body: {platform: 'android', public_key_fingerprint: deviceFingerprint(account.email)},
        });
        let deviceId;
        let how;
        if (reg.status === 200 || reg.status === 202) {
          deviceId = reg.data.device_id;
          how = reg.data.status;
          if (reg.data.status === 'pending') {
            const approved = await api('POST', `/api/v1/admin/devices/${deviceId}/approve`, {
              token: tokens.admin, tenantId: state.tenantId, body: {reason: 'rehearsal: approve test device'},
            });
            expectStatus(approved, [200], {code: undefined});
            how = 'pending, approved by admin';
          }
        } else if (reg.status === 409 && reg.data?.error_code === 'device_reenrollment_requires_second_party') {
          // The account already has another (real) device. Use that one: any active device it owns will do.
          const list = expectStatus(await api('GET', '/api/v1/admin/devices', {token: tokens.admin, tenantId: state.tenantId}), [200]);
          for (const candidate of (list.data ?? []).filter(item => item.status === 'active')) {
            const own = await api('GET', `/api/v1/mobile/devices/${candidate.id}/enrollment-status`, {token: tokens[key]});
            if (own.status === 200) {
              deviceId = candidate.id;
              how = 'existing active device';
              break;
            }
          }
          if (!deviceId) {
            throw new StepFailure('this account already has a device, and it is not active',
              'Approve (or re-enrol) the account\'s existing device in the dashboard, then re-run.');
          }
        } else {
          expectStatus(reg, [200, 202], {
            causeFor: res => res.data?.error_code === 'device_enrollment_closed'
              ? 'This rehearsal device was rejected or revoked earlier and cannot be re-enrolled. Use a different test account.'
              : undefined,
          });
        }
        const check = expectStatus(await api('GET', `/api/v1/mobile/devices/${deviceId}/enrollment-status`, {token: tokens[key]}), [200]);
        if (check.data.status !== 'active') throw new StepFailure(`device status is "${check.data.status}"`, 'The device was not activated; approve it in the dashboard.');
        devices[key] = deviceId;
        return `${how}, device ${deviceId.slice(0, 8)}...`;
      });
    };
    await ensureDevice('a');
    await ensureDevice('b');

    // 6. Who is B, and is B eligible for A?
    let secondPartyId;
    await step('Person A sees Person B as an eligible second party for the locker', async () => {
      adminDevices = expectStatus(await api('GET', '/api/v1/admin/devices', {token: tokens.admin, tenantId: state.tenantId}), [200]).data ?? [];
      secondPartyId = adminDevices.find(item => item.id === devices.b)?.user;
      if (!secondPartyId) throw new StepFailure('could not map Person B\'s device to an enrolled user', 'The admin device list does not contain the device just used; check the tenant.');
      const res = expectStatus(await api('GET', `/api/v1/mobile/eligible-second-parties?locker_id=${device.lockerId}`, {
        token: tokens.a, deviceId: devices.a,
      }), [200], {
        causeFor: r => r.status === 403 ? 'Person A is not enrolled on this locker (access_lock.locker_enrollments).' : undefined,
      });
      if (!res.data.some(person => person.id === secondPartyId)) {
        throw new StepFailure(`Person B is not in A's ${res.data.length} eligible second part(ies)`, explainHttpFailure({status: 400, code: 'second_party_not_eligible'}));
      }
      return `${res.data.length} eligible`;
    });

    // 7. Presence at the locker, before any request.
    for (const [key, ble] of [['a', bleA], ['b', bleB]]) {
      await step(`${config.accounts[key].label}: report presence at the locker (BLE session ${ble.slice(0, 4)}...)`, async () => {
        const res = expectStatus(await api('POST', '/api/v1/mobile/locker-presence-sessions', {
          token: tokens[key], deviceId: devices[key], body: {locker_id: device.lockerId, ble_session_id: ble},
        }), [201]);
        state.sessions.push({who: key, id: res.data.session_id});
      });
    }

    // Make sure the real lock is not there before anything is created or sent.
    if (!allowReal && !state.lock.telemetryDenied) {
      const waitMs = Math.max(0, TELEMETRY_INTERVAL_MS + 3000 - (performance.now() - state.lock.watchStartedAt));
      if (waitMs > 0) console.log(dim(`  ... listening ${Math.ceil(waitMs / 1000)} s more for the real lock's 30 s heartbeat before sending the grant`));
      await waitFor(() => state.lock.telemetrySeen > 0, waitMs, 250);
      if (state.lock.telemetrySeen > 0) {
        await step('Safety: the real lock is OFF', async () => {
          throw new StepFailure('a lock heartbeat arrived on the telemetry topic: the real lock is online and subscribed',
            'Power the real lock off, or re-run with --allow-real-lock if you really want it to receive the grant. Nothing was sent to it.');
        });
      }
      console.log(`  ${green(OK)} Safety: no real-lock heartbeat heard on ${topics.telemetry.split('/').slice(-1)[0]} for ${Math.round((performance.now() - state.lock.watchStartedAt) / 1000)} s`);
    } else if (state.lock.telemetryDenied && !allowReal) {
      console.log(`  ${yellow(WARN)} could not watch the telemetry topic (subscription denied): relying on your --i-know-the-real-lock-is-off`);
    }

    // 8. Request and the busy check.
    let request;
    await step('Person A creates the unlock request (with BLE session id)', async () => {
      const res = expectStatus(await api('POST', '/api/v1/mobile/unlock-requests', {
        token: tokens.a, deviceId: devices.a,
        body: {locker_id: device.lockerId, reason: 'rehearsal dry run', ble_session_id: bleA, second_party_id: secondPartyId},
      }), [201]);
      request = res.data;
      state.requestId = request.id;
      state.cleanupRequest = true;
      state.sessions.push({who: 'a', id: request.presence_session_id});
      if (request.status !== 'pending_review') throw new StepFailure(`new request has status "${request.status}"`, 'Expected pending_review.');
      return `request ${request.id.slice(0, 8)}..., ${request.status}`;
    });

    await step('Negative: a second request while one is active is refused (409 locker_busy)', async () => {
      const res = await api('POST', '/api/v1/mobile/unlock-requests', {
        token: tokens.a, deviceId: devices.a,
        body: {locker_id: device.lockerId, reason: 'rehearsal second request', ble_session_id: bleA, second_party_id: secondPartyId},
      });
      if (res.status === 201) {
        throw new StepFailure('a second active request was accepted for the same locker',
          'The unlock_requests_one_active_per_locker constraint is missing in the database: two people could initiate at once. (A stray request now exists; it expires on its own.)');
      }
      expectStatus(res, [409], {code: 'locker_busy'});
    }, {fatal: false});

    // 9. Admin approves.
    await step('Admin approves the request (creates the OTP challenge)', async () => {
      const res = expectStatus(await api('POST', `/api/v1/admin/unlock-requests/${request.id}/approve`, {
        token: tokens.admin, tenantId: state.tenantId, body: {reason: 'rehearsal approval'},
      }), [200]);
      state.cleanupRequest = false;
      if (res.data.status !== 'approved_waiting_second_party') throw new StepFailure(`status is "${res.data.status}"`, 'Expected approved_waiting_second_party.');
      if (!res.data.otp_challenge_id) throw new StepFailure('no OTP challenge was created', 'approveRequest inserts the challenge in the same transaction; check OTP_HASH_PEPPER / OTP_ENCRYPTION_KEY in the Worker.');
      state.challengeId = res.data.otp_challenge_id;
      return `challenge ${state.challengeId.slice(0, 8)}..., delivery ${res.data.otp_delivery_status}`;
    });

    // 10. Both phones are in the request's presence session.
    const heartbeat = async key => {
      const session = state.sessions.filter(item => item.who === key).at(-1);
      expectStatus(await api('PATCH', `/api/v1/mobile/presence-sessions/${session.id}/heartbeat`, {
        token: tokens[key], deviceId: devices[key], body: {},
      }), [200]);
    };
    await step('Person B joins the request\'s presence; Person A keeps theirs fresh (heartbeat)', async () => {
      const res = expectStatus(await api('POST', '/api/v1/mobile/presence-sessions', {
        token: tokens.b, deviceId: devices.b, body: {request_id: request.id, locker_id: device.lockerId, ble_session_id: bleB},
      }), [201]);
      state.sessions.push({who: 'b', id: res.data.session_id});
      await heartbeat('a');
    });

    // 11. OTP.
    let otp;
    await step('Person B fetches the OTP challenge (decrypts the sealed code)', async () => {
      await heartbeat('a');
      await heartbeat('b');
      const res = expectStatus(await api('GET', `/api/v1/mobile/otp-challenges/${state.challengeId}`, {
        token: tokens.b, deviceId: devices.b,
      }), [200]);
      otp = res.data.otp;
      if (!/^\d{6}$/.test(otp ?? '')) throw new StepFailure('the challenge did not contain a 6-digit code', 'The OTP envelope is malformed.');
      return `6-digit code received, ${res.data.attempts_remaining} attempt(s) available`;
    });

    // 12. Wrong code.
    const commandsBeforeWrong = state.lock.commands.length;
    await step('Negative: a wrong OTP is rejected and nothing is sent to the lock', async () => {
      await heartbeat('a');
      await heartbeat('b');
      const res = expectStatus(await api('POST', `/api/v1/mobile/otp-challenges/${state.challengeId}/verify`, {
        token: tokens.b, deviceId: devices.b, body: {otp: wrongOtp(otp)},
      }), [400], {code: 'otp_invalid'});
      if (res.data.verified) throw new StepFailure('the wrong code was reported as verified', 'OTP comparison is broken.');
      await sleep(1500);
      if (state.lock.commands.length !== commandsBeforeWrong) {
        throw new StepFailure('the lock received a command after a wrong OTP', 'The Worker published a grant without a verified OTP.');
      }
      const status = expectStatus(await api('GET', `/api/v1/mobile/unlock-requests/${request.id}`, {token: tokens.a, deviceId: devices.a}), [200]).data.status;
      if (status !== 'approved_waiting_second_party') throw new StepFailure(`request moved to "${status}"`, 'A wrong code must leave the request waiting.');
      return `HTTP 400 otp_invalid, ${res.data.attempts_remaining} attempt(s) left, no grant sent`;
    }, {fatal: false});

    // 14. The real thing.
    const commandsBefore = state.lock.commands.length;
    let verifiedView;
    await step('Person B submits the correct OTP: Worker signs the grant and publishes it via EMQX REST', async () => {
      await heartbeat('a');
      await heartbeat('b');
      const res = expectStatus(await api('POST', `/api/v1/mobile/otp-challenges/${state.challengeId}/verify`, {
        token: tokens.b, deviceId: devices.b, body: {otp}, timeoutMs: 40_000,
      }), [200]);
      if (!res.data.verified) throw new StepFailure('the correct code was not accepted', 'OTP hash comparison failed; OTP_HASH_PEPPER may have changed since approval.');
      verifiedView = res.data.request;
      if (!['token_issued', 'actuated'].includes(verifiedView.status)) {
        throw new StepFailure(`the code was accepted but no grant was published (request is "${verifiedView.status}")`,
          'Both people need a fresh, request-bound presence session when the OTP is verified. A heartbeat or presence call went stale (more than 30 s), or the presence_sessions rows are missing.');
      }
      return `verified, grant published, request ${verifiedView.status}`;
    });

    // 15. The lock's view.
    let accepted;
    await step('Lock simulator received the grant on the commands topic and verified it like the firmware', async () => {
      const record = await waitFor(() => state.lock.commands[commandsBefore], 10_000);
      if (!record) {
        throw new StepFailure('the Worker said it delivered the grant but this simulated lock never received it',
          'EMQX counted another subscriber as delivery: a different client (the real lock? an MQTTX session?) is subscribed to the commands topic and took it. Check EMQX Monitoring > Subscriptions.');
      }
      const {result, claims} = record.outcome;
      const flags = `${record.bytes} bytes, QoS ${record.qos}${record.retain ? ', RETAINED' : ''}${record.dup ? ', dup' : ''}`;
      if (result !== 'accepted') {
        throw new StepFailure(`the lock rejected the grant: ${result} (${flags})`, REJECTION_HINTS[result] ?? 'See src/grant_verifier.c.');
      }
      if (record.retain) throw new StepFailure('the grant was published retained', 'Retained messages must never hold a grant (docs/DEVICE_MQTT_PROTOCOL.md).');
      const ids = [...claims.required_presence_ids].map(id => id.toLowerCase()).sort();
      if (ids.length !== 2 || ids[0] !== [bleA, bleB].sort()[0] || ids[1] !== [bleA, bleB].sort()[1]) {
        throw new StepFailure('required_presence_ids are not exactly the two BLE sessions of this run', REJECTION_HINTS.presence);
      }
      accepted = {record, claims};
      return `accepted (${flags}); key_id ${claims.key_id}, lifetime ${claims.expires_at - claims.issued_at} s, presence ids match both phones`;
    });

    await step('Lock simulator published unlock_grant_accepted (same JSON as the firmware) on the events topic', async () => {
      const ok = await waitFor(() => accepted.record.eventPublished !== null, 8000);
      if (!ok || !accepted.record.eventPublished) {
        throw new StepFailure(`the events publish failed${accepted.record.eventError ? `: ${accepted.record.eventError}` : ' (no PUBACK in 8 s)'}`,
          `The broker's ACL does not let "${config.mqttUsername}" publish to ${topics.events}.`);
      }
      return `grant ${accepted.claims.grant_id.slice(0, 8)}...`;
    });

    // 16. The Worker learns the result through the EMQX rule.
    let finalView;
    await step('EMQX rule forwards the event to /api/v1/broker/lock-events; request becomes "actuated"', async () => {
      const seen = new Set();
      const deadline = performance.now() + POLL_TIMEOUT_MS;
      for (;;) {
        const res = expectStatus(await api('GET', `/api/v1/mobile/unlock-requests/${request.id}`, {token: tokens.b, deviceId: devices.b}), [200]);
        finalView = res.data;
        if (!seen.has(finalView.status)) seen.add(finalView.status);
        if (finalView.status === 'actuated') break;
        if (finalView.status === 'aborted') {
          throw new StepFailure('the request was aborted', 'The Worker recorded an unlock_grant_rejected event for this grant. See the lock simulator result above.');
        }
        if (performance.now() > deadline) {
          throw new StepFailure(`still "${finalView.status}" ${Math.round(POLL_TIMEOUT_MS / 1000)} s after the lock reported success`,
            'The lock\'s event never reached the Worker, so check, in order: (1) EMQX Data Integration rule "SELECT topic, payload FROM \\"locks/+/+/events\\"" is enabled and its action metrics show matched/success/failed; ' +
            '(2) the HTTP connector URL is the deployed Worker and the path is /api/v1/broker/lock-events; (3) its Authorization header is "Bearer <LOCK_EVENT_SECRET>" and equals the Worker secret (a mismatch gives 401 in the rule metrics, an unset secret gives 503); ' +
            '(4) body template {"topic":"${topic}","payload":${payload}}; (5) npx wrangler tail shows lock.unmatched_result or request.failed.');
        }
        await sleep(500);
      }
      return `after ${Math.round(performance.now() - accepted.record.eventAt)} ms; path ${[...seen].join(' > ')}`;
    });

    // 17. Final assertions.
    await step('Final state: request is "actuated" for exactly the grant the lock accepted, with one command sent', async () => {
      if (finalView.status !== 'actuated') throw new StepFailure(`status is "${finalView.status}"`, 'Expected actuated.');
      if (finalView.grant_id !== accepted.claims.grant_id) {
        throw new StepFailure('the request\'s grant_id differs from the grant the lock accepted', 'Two grants were issued for one request.');
      }
      const commandCount = state.lock.commands.length - commandsBefore;
      if (commandCount !== 1) throw new StepFailure(`the lock received ${commandCount} grant commands for this request`, 'Expected exactly one.');
      const admin = expectStatus(await api('GET', `/api/v1/admin/unlock-requests/${request.id}`, {token: tokens.admin, tenantId: state.tenantId}), [200]);
      if (admin.data.status !== 'actuated') throw new StepFailure(`the dashboard API reports "${admin.data.status}"`, 'Mobile and admin views disagree.');
      return `dashboard API agrees: ${admin.data.status}`;
    });
  } catch (error) {
    if (error instanceof Abort) aborted = true;
    else {
      aborted = true;
      outcomeNote = error instanceof Error ? error.message : String(error);
      results.push({title: 'Unexpected error', ok: false});
      console.log(`  ${red(BAD)} unexpected error: ${redact(outcomeNote)}`);
    }
  }

  await step('Cleanup: end presence sessions and disconnect the simulated lock', async () => {
    await cleanup();
  }, {fatal: false});

  const failed = results.filter(result => !result.ok);
  const passed = !aborted && failed.length === 0;
  console.log('');
  if (passed) {
    console.log(green(bold(`  ========  PASS: the full unlock flow reached "actuated" (${elapsed()})  ========`)));
    console.log(dim('  Worker, Hyperdrive/Supabase, OTP, grant signing, EMQX REST publish, the lock\'s verification and the EMQX rule webhook all work.'));
    console.log(dim('  Not covered: BLE, the real ESP32 (its clock/NTP, TLS, relay) and the phones\' UI.'));
  } else {
    console.log(red(bold(`  ========  FAIL: ${failed.length} step(s) failed${aborted ? ', run stopped early' : ''} (${elapsed()})  ========`)));
    for (const result of failed) console.log(red(`    ${BAD} ${result.title}`));
    if (state.requestId) {
      console.log(yellow(`  Request ${state.requestId} may still hold the locker. It frees itself: about 3 minutes while it waits for the OTP, about a minute after a published grant that the lock never confirmed, up to 10 minutes otherwise. Do not start the real demo before then (or set its status to 'aborted' in Supabase).`));
    }
  }
  console.log('');
  return passed ? 0 : 1;
}

main().then(code => {
  closePrompts();
  process.exit(code);
}, error => {
  closePrompts();
  console.error(red(`\nrehearsal could not start: ${error instanceof Error ? error.message : 'unknown error'}`));
  process.exit(2);
});
