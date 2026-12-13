/** The MQTT grant publisher against an in-memory broker that speaks just enough MQTT 5. */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {GrantDeliveryFailed} from '../src/grants.ts';
import {grantProviders, mqttPublisher} from '../src/providers.ts';
import {parseBrokerUrl, type MqttSocket, type MqttSocketFactory} from '../src/mqtt.ts';
import {generateKeysForTest} from './mqtt-keys.ts';

const TENANT = '28d603d7-2164-4ab3-adb6-0d53334e98e6';
const LOCKER = '5b2d7a53-1c0e-4e57-9d3b-3f7a8d2c6a11';
const TOPIC = `locks/${TENANT}/${LOCKER}/commands`;
const PASSWORD = 'p4ss-w0rd-SENTINEL-9f3c';
const URL = 'mqtts://broker.test:8883';

interface Packet {
  type: number;
  flags: number;
  body: Uint8Array;
  raw: Uint8Array;
}

/** Splits a byte stream into MQTT packets. */
function parsePackets(bytes: Uint8Array): Packet[] {
  const out: Packet[] = [];
  let at = 0;
  while (at < bytes.length) {
    let length = 0;
    let multiplier = 1;
    let index = at + 1;
    for (;;) {
      const digit = bytes[index++]!;
      length += (digit & 0x7f) * multiplier;
      multiplier *= 128;
      if ((digit & 0x80) === 0) break;
    }
    out.push({type: bytes[at]! >> 4, flags: bytes[at]! & 0x0f, body: bytes.slice(index, index + length), raw: bytes.slice(at, index + length)});
    at = index + length;
  }
  return out;
}

const concat = (...parts: number[][]) => Uint8Array.from(parts.flat());
/** CONNACK: 0x20, remaining length, session-present flags, reason code, empty properties. */
const connack = (reason: number) => concat([0x20, 3, 0, reason, 0]);
/** PUBACK for packet id 1. A `null` reason gives the 2-byte form. */
const puback = (reason: number | null) => reason === null ? concat([0x40, 2, 0, 1]) : concat([0x40, 4, 0, 1, reason, 0]);

interface BrokerScript {
  connack?: Uint8Array | null; // null: never answer
  puback?: Uint8Array | null;
  /** Deliver each response as pieces of at most this many bytes. */
  chunk?: number;
  /** Extra bytes the broker sends right after CONNACK, before PUBACK. */
  afterConnack?: Uint8Array;
}

function fakeBroker(script: BrokerScript = {}) {
  const received: Packet[] = [];
  const state = {closed: false, opened: false};
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const send = (bytes: Uint8Array) => {
    const size = script.chunk ?? bytes.length;
    for (let at = 0; at < bytes.length; at += size) controller.enqueue(bytes.slice(at, at + size));
  };
  const socket: MqttSocket = {
    readable: new ReadableStream<Uint8Array>({start(c) { controller = c; }}),
    writable: new WritableStream<Uint8Array>({
      write(chunk) {
        for (const packet of parsePackets(chunk)) {
          received.push(packet);
          if (packet.type === 1 && script.connack !== null) {
            send(script.connack ?? connack(0));
            if (script.afterConnack) send(script.afterConnack);
          }
          if (packet.type === 3 && script.puback !== null) send(script.puback ?? puback(0));
        }
      },
    }),
    opened: Promise.resolve().then(() => { state.opened = true; }),
    close() {
      state.closed = true;
      try { controller.close(); } catch { /* already closed */ }
    },
  };
  const connectImpl: MqttSocketFactory = vi.fn(() => socket);
  return {connectImpl, received, state};
}

const publisher = (connectImpl: MqttSocketFactory, extra: {timeoutMs?: number} = {}) =>
  mqttPublisher({url: URL, username: 'worker', password: PASSWORD, connectImpl, ...extra});

const failure = async (run: Promise<void>) => {
  const error = await run.then(() => null, caught => caught);
  expect(error).toBeInstanceOf(GrantDeliveryFailed);
  return error as GrantDeliveryFailed;
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('MQTT publisher', () => {
  it('delivers on a PUBACK with reason 0x00', async () => {
    const broker = fakeBroker();
    await publisher(broker.connectImpl).publish(TENANT, LOCKER, 'grant', '{"grant":{}}');
    expect(broker.connectImpl).toHaveBeenCalledWith('broker.test', 8883);
    expect(broker.received.map(p => p.type)).toEqual([1, 3, 14]); // CONNECT, PUBLISH, DISCONNECT
    expect(broker.state.closed).toBe(true);
  });

  it('accepts the 2-byte PUBACK form as success', async () => {
    const broker = fakeBroker({puback: puback(null)});
    await publisher(broker.connectImpl).publish(TENANT, LOCKER, 'grant', '{}');
  });

  it('fails with no_subscriber on reason 0x10', async () => {
    const broker = fakeBroker({puback: puback(0x10)});
    const error = await failure(publisher(broker.connectImpl).publish(TENANT, LOCKER, 'grant', '{}'));
    expect(error.reason).toBe('no_subscriber');
    expect(broker.state.closed).toBe(true);
  });

  it.each([[0x87, 'broker_puback_0x87'], [0x90, 'broker_puback_0x90'], [0x97, 'broker_puback_0x97']])(
    'does not treat PUBACK 0x%s as delivered', async (reason, expected) => {
      const broker = fakeBroker({puback: puback(reason)});
      expect((await failure(publisher(broker.connectImpl).publish(TENANT, LOCKER, 'grant', '{}'))).reason).toBe(expected);
    });

  it.each([[0x86, 'broker_auth'], [0x87, 'broker_auth'], [0x80, 'broker_refused'], [0x84, 'broker_refused'], [0x97, 'broker_refused']])(
    'maps CONNACK 0x%s to %s and never publishes', async (reason, expected) => {
      const broker = fakeBroker({connack: connack(reason)});
      expect((await failure(publisher(broker.connectImpl).publish(TENANT, LOCKER, 'grant', '{}'))).reason).toBe(expected);
      expect(broker.received.some(p => p.type === 3)).toBe(false);
      expect(broker.state.closed).toBe(true);
    });

  it('reassembles packets split across many chunks, byte by byte', async () => {
    const broker = fakeBroker({chunk: 1, afterConnack: concat([0xd0, 0])}); // a stray PINGRESP is ignored
    await publisher(broker.connectImpl).publish(TENANT, LOCKER, 'grant', '{}');
    const delayed = fakeBroker({chunk: 2, puback: puback(0x10)});
    expect((await failure(publisher(delayed.connectImpl).publish(TENANT, LOCKER, 'grant', '{}'))).reason).toBe('no_subscriber');
  });

  it('handles CONNACK and PUBACK arriving in one chunk', async () => {
    const both = fakeBroker({connack: concat([...connack(0), ...puback(0)])});
    // The PUBACK is sent before the PUBLISH, so the client sees it in the right order after publishing.
    await publisher(both.connectImpl).publish(TENANT, LOCKER, 'grant', '{}');
  });

  it('fails on an unexpected packet type', async () => {
    const broker = fakeBroker({connack: concat([0x90, 3, 0, 1, 0])}); // SUBACK
    expect((await failure(publisher(broker.connectImpl).publish(TENANT, LOCKER, 'grant', '{}'))).reason).toBe('broker_protocol');
  });

  it('fails when the broker acknowledges another packet id', async () => {
    const broker = fakeBroker({puback: concat([0x40, 2, 0, 9])});
    expect((await failure(publisher(broker.connectImpl).publish(TENANT, LOCKER, 'grant', '{}'))).reason).toBe('broker_protocol');
  });

  it('fails when the broker disconnects instead of acknowledging', async () => {
    const broker = fakeBroker({puback: concat([0xe0, 2, 0x8b, 0])});
    expect((await failure(publisher(broker.connectImpl).publish(TENANT, LOCKER, 'grant', '{}'))).reason).toBe('broker_disconnected');
  });

  it('times out when the broker never answers CONNECT', async () => {
    const broker = fakeBroker({connack: null});
    const started = Date.now();
    const error = await failure(publisher(broker.connectImpl, {timeoutMs: 80}).publish(TENANT, LOCKER, 'grant', '{}'));
    expect(error.reason).toBe('broker_timeout');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(broker.state.closed).toBe(true);
  });

  it('times out when the broker never answers PUBLISH, and sends DISCONNECT', async () => {
    const broker = fakeBroker({puback: null});
    const error = await failure(publisher(broker.connectImpl, {timeoutMs: 80}).publish(TENANT, LOCKER, 'grant', '{}'));
    expect(error.reason).toBe('broker_timeout');
    expect(broker.received.map(p => p.type)).toEqual([1, 3, 14]);
    expect(broker.state.closed).toBe(true);
  });

  it('reports an unreachable broker when the connection hangs or fails', async () => {
    const hanging = vi.fn(() => new Promise<MqttSocket>(() => undefined));
    expect((await failure(publisher(hanging, {timeoutMs: 60}).publish(TENANT, LOCKER, 'grant', '{}'))).reason).toBe('broker_unreachable');
    const refusing = vi.fn(async (): Promise<MqttSocket> => { throw new Error(`ECONNREFUSED for ${PASSWORD}`); });
    expect((await failure(publisher(refusing).publish(TENANT, LOCKER, 'grant', '{}'))).reason).toBe('broker_unreachable');
  });

  it('closes a socket that connects only after the deadline', async () => {
    const broker = fakeBroker();
    const late: MqttSocketFactory = () => new Promise(resolve => setTimeout(() => resolve({
      readable: new ReadableStream<Uint8Array>(), writable: new WritableStream<Uint8Array>(), close: () => { broker.state.closed = true; },
    }), 150));
    expect((await failure(publisher(late, {timeoutMs: 50}).publish(TENANT, LOCKER, 'grant', '{}'))).reason).toBe('broker_unreachable');
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(broker.state.closed).toBe(true);
  });

  it('reports an unreachable broker when the stream ends early', async () => {
    const ended: MqttSocketFactory = () => ({
      readable: new ReadableStream<Uint8Array>({start(c) { c.close(); }}),
      writable: new WritableStream<Uint8Array>(),
      close() {},
    });
    expect((await failure(publisher(ended).publish(TENANT, LOCKER, 'grant', '{}'))).reason).toBe('broker_unreachable');
  });

  it('writes the exact PUBLISH bytes: QoS 1, packet id 1, empty properties, UTF-8 payload', async () => {
    const broker = fakeBroker();
    const payload = `{"grant":{"note":"café ${'x'.repeat(300)}"}}`; // forces a 2-byte remaining length
    await publisher(broker.connectImpl).publish(TENANT, LOCKER, 'grant', payload);
    const sent = broker.received.find(p => p.type === 3)!;
    const topic = Buffer.from(TOPIC, 'utf8');
    const body = Buffer.concat([Buffer.from([0, topic.length]), topic, Buffer.from([0, 1, 0]), Buffer.from(payload, 'utf8')]);
    const remaining = [(body.length & 0x7f) | 0x80, body.length >> 7];
    expect(Buffer.from(sent.raw)).toEqual(Buffer.concat([Buffer.from([0x32, ...remaining]), body]));
    expect(sent.flags).toBe(0x02); // QoS 1, retain 0, dup 0
  });

  it('writes a CONNECT for MQTT 5 with a clean start and the credentials', async () => {
    const broker = fakeBroker();
    await publisher(broker.connectImpl).publish(TENANT, LOCKER, 'grant', '{}');
    const body = broker.received[0]!.body;
    expect(Array.from(body.slice(0, 11))).toEqual([0, 4, 0x4d, 0x51, 0x54, 0x54, 5, 0xc2, 0, 30, 0]);
    const text = Buffer.from(body.slice(11));
    const idLength = text.readUInt16BE(0);
    const clientId = text.subarray(2, 2 + idLength).toString();
    expect(clientId).toMatch(/^worker-grant-[0-9a-f]{8}$/);
    let at = 2 + idLength;
    const userLength = text.readUInt16BE(at);
    expect(text.subarray(at + 2, at + 2 + userLength).toString()).toBe('worker');
    at += 2 + userLength;
    const passwordLength = text.readUInt16BE(at);
    expect(text.subarray(at + 2, at + 2 + passwordLength).toString()).toBe(PASSWORD);
    expect(at + 2 + passwordLength).toBe(text.length);
  });

  it('never puts the password in an error or in console output', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(name => vi.spyOn(console, name).mockImplementation(() => undefined));
    const errors: unknown[] = [];
    for (const script of [{connack: connack(0x86)}, {connack: connack(0x80)}, {puback: puback(0x10)}, {puback: puback(0x87)}]) {
      const broker = fakeBroker(script);
      errors.push(await failure(publisher(broker.connectImpl).publish(TENANT, LOCKER, 'grant', '{}')));
    }
    const leaky: MqttSocketFactory = async () => { throw new Error(`connect failed with ${PASSWORD}`); };
    errors.push(await failure(publisher(leaky).publish(TENANT, LOCKER, 'grant', '{}')));
    for (const error of errors as GrantDeliveryFailed[]) {
      expect(`${error.message} ${error.reason} ${error.stack}`).not.toContain(PASSWORD);
    }
    for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain(PASSWORD);
  });

  it.each([['+', LOCKER], [TENANT, '#'], ['not-a-uuid', LOCKER], [TENANT, `${LOCKER}/../x`]])(
    'refuses tenant %s / locker %s before connecting', async (tenant, locker) => {
      const broker = fakeBroker();
      expect((await failure(publisher(broker.connectImpl).publish(tenant, locker, 'grant', '{}'))).reason).toBe('invalid_topic');
      expect(broker.connectImpl).not.toHaveBeenCalled();
    });
});

describe('broker URL', () => {
  it('accepts mqtts with an optional port and nothing else', () => {
    expect(parseBrokerUrl('mqtts://d9665f16.ala.asia-southeast1.emqxsl.com:8883')).toEqual({host: 'd9665f16.ala.asia-southeast1.emqxsl.com', port: 8883});
    expect(parseBrokerUrl(' mqtts://broker.test/ ')).toEqual({host: 'broker.test', port: 8883});
    for (const bad of ['mqtt://broker.test:1883', 'tcp://broker.test:8883', 'https://broker.test', 'broker.test:8883',
      'mqtts://user:pw@broker.test:8883', 'mqtts://broker.test:0', 'mqtts://broker.test:99999', 'mqtts://', 'mqtts://broker.test/path']) {
      expect(() => parseBrokerUrl(bad)).toThrow();
    }
    expect(() => mqttPublisher({url: 'mqtt://broker.test:1883', username: 'u', password: 'p'})).toThrow();
  });
});

describe('publisher selection', () => {
  it('prefers MQTT when all three settings exist, else the REST API, else nothing', async () => {
    const keys = await generateKeysForTest();
    const base = {SUPABASE_URL: 'https://x.supabase.co', GRANT_SIGNING_PRIVATE_KEY: keys.privateKeyBase64, GRANT_SIGNING_KEY_ID: keys.keyId};
    const rest = {EMQX_API_URL: 'https://broker.test:8443/api/v5', EMQX_APP_ID: 'id', EMQX_APP_SECRET: 'secret'};
    const mqtt = {MQTT_BROKER_URL: URL, MQTT_USERNAME: 'worker', MQTT_PASSWORD: PASSWORD};
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const mqttOnly = await grantProviders({...base, ...mqtt});
    expect(mqttOnly.signer).not.toBeNull();
    expect(mqttOnly.publisher).not.toBeNull();
    const both = await grantProviders({...base, ...rest, ...mqtt});
    expect(both.publisher).not.toBeNull();
    expect((await grantProviders({...base, ...rest})).publisher).not.toBeNull();

    // MQTT takes priority: with both configured, a publish goes to a socket, not to fetch.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('REST must not be used'));
    await expect(both.publisher!.publish('+', LOCKER, 'g', '{}')).rejects.toMatchObject({reason: 'invalid_topic'});
    expect(fetchSpy).not.toHaveBeenCalled();

    // Partial MQTT settings fall back to REST, or to nothing. Names only in the warning.
    expect((await grantProviders({...base, ...rest, MQTT_BROKER_URL: URL, MQTT_USERNAME: 'worker'})).publisher).not.toBeNull();
    expect(await grantProviders({...base, MQTT_BROKER_URL: URL, MQTT_USERNAME: 'worker', MQTT_PASSWORD: ''})).toEqual({signer: null, publisher: null});
    expect(await grantProviders({...base, ...mqtt, MQTT_BROKER_URL: 'mqtt://broker.test:1883'})).toEqual({signer: null, publisher: null});
    expect(JSON.stringify(warn.mock.calls)).not.toContain(PASSWORD);
  });
});
