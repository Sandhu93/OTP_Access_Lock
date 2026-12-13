/** Creates the grant signing key pair for the hosted Worker and, optionally, probes the lock.
 *
 *   node scripts/setup-grant-key.mjs            new key: Worker secret + firmware header
 *   node scripts/setup-grant-key.mjs --probe    the same, then wait for the flash and send a probe
 *   node scripts/setup-grant-key.mjs --local    fallback: key goes to worker/.dev.vars (gitignored)
 *                                               for `npm run dev`, not to Cloudflare
 *
 * The private key is piped straight into `wrangler secret put`. It is never printed, and with the
 * default mode never written to disk. `--local` writes it only to the gitignored .dev.vars file.
 * Running this again replaces the key, so the lock must be rebuilt and flashed again.
 *
 * The probe is a validly signed grant naming BLE sessions that do not exist. It cannot open the
 * lock: a lock that received it and trusts the key logs `grant verification result=presence`. */
import {spawn} from 'node:child_process';
import {randomBytes, randomUUID, webcrypto} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {Writable} from 'node:stream';
import {fileURLToPath, pathToFileURL} from 'node:url';

/** Must equal GRANT_SIGNING_KEY_ID in wrangler.jsonc. */
export const KEY_ID = 'access-lock-worker-v1';
const HEADER = fileURLToPath(new URL('../../include/demo_device_config.h', import.meta.url));
const DEV_VARS = fileURLToPath(new URL('../.dev.vars', import.meta.url));
const ECDSA_P256 = {name: 'ECDSA', namedCurve: 'P-256'};
const PROBE_TTL_SECONDS = 45;

export async function generateKeys() {
  const pair = await webcrypto.subtle.generateKey(ECDSA_P256, true, ['sign', 'verify']);
  const [pkcs8, point, spki] = await Promise.all([
    webcrypto.subtle.exportKey('pkcs8', pair.privateKey),
    webcrypto.subtle.exportKey('raw', pair.publicKey),
    webcrypto.subtle.exportKey('spki', pair.publicKey),
  ]);
  return {
    signingKey: pair.privateKey,
    privateKeyBase64: Buffer.from(pkcs8).toString('base64'),
    publicPoint: new Uint8Array(point),
    publicPem: `-----BEGIN PUBLIC KEY-----\n${Buffer.from(spki).toString('base64').match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----\n`,
  };
}

/** Replaces only the three signing definitions; Wi-Fi, MQTT and ID settings are left as they are. */
export function updateDeviceHeader(text, {keyId, publicPoint, publicPem}) {
  if (publicPoint.length !== 65 || publicPoint[0] !== 4) throw new Error('expected an uncompressed P-256 point');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const bytes = Array.from(publicPoint, byte => `0x${byte.toString(16).padStart(2, '0')}`).join(',');
  const pemLines = publicPem.trimEnd().split('\n').map(line => `"${line}\\n"`);
  const replacements = [
    [/^#define DEMO_SIGNING_KEY_ID[ \t].*?(?=\r?$)/m, `#define DEMO_SIGNING_KEY_ID "${keyId}"`],
    [/^static const uint8_t DEMO_SIGNING_PUBLIC_KEY\[\] = \{[^}]*\};/m,
      `static const uint8_t DEMO_SIGNING_PUBLIC_KEY[] = { ${bytes} };`],
    // The macro may continue over several lines ending in a backslash.
    [/^#define DEMO_SIGNING_PUBLIC_KEY_PEM[ \t](?:.*\\\r?\n)*.*?(?=\r?$)/m,
      `#define DEMO_SIGNING_PUBLIC_KEY_PEM ${pemLines.join(`\\${eol}`)}`],
  ];
  return replacements.reduce((result, [pattern, replacement]) => {
    if (!pattern.test(result)) throw new Error(`demo_device_config.h has no line matching ${pattern.source}`);
    return result.replace(pattern, () => replacement);
  }, text);
}

export function headerString(text, name) {
  const match = new RegExp(`^#define ${name}[ \\t]+"([^"]*)"`, 'm').exec(text);
  if (!match) throw new Error(`demo_device_config.h does not define ${name}`);
  return match[1];
}

/** The same claim order and envelope as src/grants.ts, which the lock re-serializes and verifies. */
export async function buildProbe(signingKey, {tenantId, lockerId, keyId, now = Math.floor(Date.now() / 1000)}) {
  const grant = JSON.stringify({
    grant_id: randomUUID(),
    request_id: randomUUID(),
    tenant_id: tenantId,
    locker_id: lockerId,
    required_presence_ids: [randomBytes(8).toString('hex'), randomBytes(8).toString('hex')],
    issued_at: now,
    expires_at: now + PROBE_TTL_SECONDS,
    key_id: keyId,
    nonce: randomBytes(24).toString('base64url'),
  });
  const signature = await webcrypto.subtle.sign({name: 'ECDSA', hash: 'SHA-256'}, signingKey, Buffer.from(grant));
  return `{"grant":${grant},"signature":"${Buffer.from(signature).toString('base64url')}","algorithm":"ES256"}`;
}

/** Sets one NAME=value line in .dev.vars text, replacing an existing NAME and keeping every other line. */
export function setDevVar(text, name, value) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const line = `${name}=${value}`;
  const pattern = new RegExp(`^${name}=.*$`, 'm');
  if (pattern.test(text)) return text.replace(pattern, () => line);
  return `${text}${text === '' || text.endsWith('\n') ? '' : eol}${line}${eol}`;
}

function putSecret(name, value) {
  return new Promise((resolve, reject) => {
    // `name` is a constant from this file. The shell is needed to find npx.cmd on Windows.
    const child = spawn(`npx wrangler secret put ${name}`, {shell: true, stdio: ['pipe', 'inherit', 'inherit']});
    child.on('error', reject);
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`wrangler secret put ${name} failed`))));
    child.stdin.end(value);
  });
}

function ask(question, {hidden = false} = {}) {
  let muted = false;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (!muted) process.stdout.write(chunk, encoding);
      done();
    },
  });
  const reader = createInterface({input: process.stdin, output, terminal: process.stdin.isTTY});
  return new Promise(resolve => {
    reader.question(question, answer => {
      reader.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer.trim());
    });
    muted = hidden;
  });
}

async function sendProbe(signingKey, header) {
  await ask('\nBuild and flash the firmware now. When the serial log shows the MQTT subscription is acknowledged, press Enter. ');
  const apiUrl = (await ask('EMQX API endpoint (https://...:8443/api/v5): ')).replace(/\/+$/, '');
  if (!apiUrl.startsWith('https://')) throw new Error('the EMQX API endpoint must start with https://');
  const appId = await ask('EMQX App ID: ');
  const appSecret = await ask('EMQX App Secret (hidden): ', {hidden: true});
  const tenantId = headerString(header, 'DEMO_TENANT_ID');
  const lockerId = headerString(header, 'DEMO_LOCKER_ID');
  const payload = await buildProbe(signingKey, {tenantId, lockerId, keyId: KEY_ID});
  const response = await fetch(`${apiUrl}/publish`, {
    method: 'POST',
    headers: {Authorization: `Basic ${Buffer.from(`${appId}:${appSecret}`).toString('base64')}`, 'Content-Type': 'application/json'},
    body: JSON.stringify({topic: `locks/${tenantId}/${lockerId}/commands`, payload, qos: 1, retain: false}),
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 200) {
    console.log('Probe delivered to a subscriber. The lock log should show: grant verification result=presence');
  } else if (response.status === 202) {
    console.log('The broker found no subscriber: the lock is not connected to its command topic.');
  } else {
    console.log(`The broker refused the probe (HTTP ${response.status}). Check the endpoint and API key.`);
  }
}

async function main() {
  const probe = process.argv.includes('--probe');
  const local = process.argv.includes('--local');
  const header = await readFile(HEADER, 'utf8');
  const keys = await generateKeys();
  // Check the header can be updated before changing anything in Cloudflare.
  const updated = updateDeviceHeader(header, {keyId: KEY_ID, publicPoint: keys.publicPoint, publicPem: keys.publicPem});
  if (local) {
    const existing = await readFile(DEV_VARS, 'utf8').catch(() => '');
    await writeFile(DEV_VARS, setDevVar(existing, 'GRANT_SIGNING_PRIVATE_KEY', keys.privateKeyBase64));
  } else {
    await putSecret('GRANT_SIGNING_PRIVATE_KEY', keys.privateKeyBase64);
  }
  await writeFile(HEADER, updated);
  console.log(`\nSigning key ${KEY_ID} stored in ${local ? 'worker/.dev.vars (local only)' : 'Cloudflare'}. Public key written to include/demo_device_config.h.`);
  if (probe) await sendProbe(keys.signingKey, updated);
  else console.log('Build and flash the firmware so the lock trusts the new key.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'setup failed');
    process.exitCode = 1;
  });
}
