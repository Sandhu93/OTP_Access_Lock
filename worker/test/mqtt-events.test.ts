/** Pulling lock events over MQTT 5 from an in-memory broker with a persistent session. */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {GrantDeliveryFailed} from '../src/grants.ts';
import {createLockEventPuller} from '../src/lock-events.ts';
import {pullLockEvents, type MqttSocket, type MqttSocketFactory} from '../src/mqtt.ts';
import {connack, disconnectFromBroker, eventBroker, suback, type QueuedMessage} from './fake-event-broker.ts';

const TENANT = '28d603d7-2164-4ab3-adb6-0d53334e98e6';
const LOCKER = '5b2d7a53-1c0e-4e57-9d3b-3f7a8d2c6a11';
const TOPIC = `locks/${TENANT}/${LOCKER}/events`;
const PASSWORD = 'p4ss-w0rd-SENTINEL-9f3c';
const SECRET_PAYLOAD = 'payload-SENTINEL-77aa';
const URL = 'mqtts://broker.test:8883';

const message = (payload: string, extra: Partial<QueuedMessage> = {}): QueuedMessage => ({topic: TOPIC, payload, ...extra});

function pull(
  connectImpl: MqttSocketFactory,
  onEvent: (topic: string, payload: string) => Promise<void> = async () => undefined,
  extra: {budgetMs?: number; quietMs?: number; clientId?: string} = {},
) {
  return pullLockEvents({url: URL, username: 'worker', password: PASSWORD, connectImpl, onEvent, quietMs: 80, budgetMs: 1500, ...extra});
}

const failure = async (run: Promise<unknown>) => {
  const error = await run.then(() => null, caught => caught);
  expect(error).toBeInstanceOf(GrantDeliveryFailed);
  return error as GrantDeliveryFailed;
};

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pullLockEvents handshake', () => {
  it('connects with a fixed client id, no clean start and a 3600 s session, then subscribes at QoS 1', async () => {
    const broker = eventBroker();
    await pull(broker.connectImpl);
    expect(broker.connectImpl).toHaveBeenCalledWith('broker.test', 8883);

    const body = broker.received[0]!.body;
    // "MQTT", level 5, flags: user + password, NO clean start; keepalive 30; properties: 0x11 = 3600.
    expect(Array.from(body.slice(0, 18))).toEqual([0, 4, 0x4d, 0x51, 0x54, 0x54, 5, 0xc0, 0, 30, 5, 0x11, 0, 0, 0x0e, 0x10, 0, 13]);
    const text = Buffer.from(body.slice(16));
    expect(text.subarray(2, 2 + text.readUInt16BE(0)).toString()).toBe('worker-events');

    const subscribe = broker.received.find(packet => packet.type === 8)!;
    expect(subscribe.flags).toBe(0x02);
    const filter = Buffer.from('locks/+/+/events');
    expect(Buffer.from(subscribe.body)).toEqual(Buffer.concat([
      Buffer.from([0, 1, 0, 0, filter.length]), filter, Buffer.from([0x01]),
    ]));
  });

  it('ends with a plain DISCONNECT that carries no session expiry, and closes the socket', async () => {
    const broker = eventBroker();
    await pull(broker.connectImpl);
    expect(broker.types()).toEqual([1, 8, 14]);
    const disconnect = broker.received.find(packet => packet.type === 14)!;
    expect(Array.from(disconnect.raw)).toEqual([0xe0, 0]); // reason 0, no properties: the session stays
    expect(broker.sockets[0]!.closed).toBe(true);
  });

  it('uses a custom client id and refuses a malformed one before connecting', async () => {
    const broker = eventBroker();
    await pull(broker.connectImpl, undefined, {clientId: 'events-2'});
    expect(Buffer.from(broker.received[0]!.body).includes(Buffer.from('events-2'))).toBe(true);
    const other = eventBroker();
    await expect(pull(other.connectImpl, undefined, {clientId: 'bad id/#'})).rejects.toThrow();
    expect(other.connectImpl).not.toHaveBeenCalled();
  });

  it.each([[0x86, 'broker_auth'], [0x87, 'broker_auth'], [0x80, 'broker_refused'], [0x97, 'broker_refused']])(
    'maps CONNACK 0x%s to %s and never subscribes', async (reason, expected) => {
      const broker = eventBroker([], {connack: connack(reason)});
      expect((await failure(pull(broker.connectImpl))).reason).toBe(expected);
      expect(broker.types()).not.toContain(8);
      expect(broker.sockets[0]!.closed).toBe(true);
    });

  it('fails when the broker refuses the subscription (not authorized)', async () => {
    const broker = eventBroker([], {suback: suback(0x87)});
    expect((await failure(pull(broker.connectImpl))).reason).toBe('broker_subscribe_refused');
    expect(broker.sockets[0]!.closed).toBe(true);
  });

  it('times out when the broker never answers CONNECT or SUBSCRIBE', async () => {
    const silent = eventBroker([], {connack: null});
    const started = Date.now();
    expect((await failure(pull(silent.connectImpl, undefined, {budgetMs: 100}))).reason).toBe('broker_timeout');
    expect(Date.now() - started).toBeLessThan(1500);
    expect(silent.sockets[0]!.closed).toBe(true);

    const noSuback = eventBroker([], {suback: null});
    expect((await failure(pull(noSuback.connectImpl, undefined, {budgetMs: 100}))).reason).toBe('broker_timeout');
    expect(noSuback.sockets[0]!.closed).toBe(true);
  });

  it('reports an unreachable broker when the connection hangs or fails', async () => {
    const hanging = vi.fn(() => new Promise<MqttSocket>(() => undefined));
    expect((await failure(pull(hanging, undefined, {budgetMs: 80}))).reason).toBe('broker_unreachable');
    const refusing = vi.fn(async (): Promise<MqttSocket> => { throw new Error(`ECONNREFUSED ${PASSWORD}`); });
    expect((await failure(pull(refusing))).reason).toBe('broker_unreachable');
  });

  it('refuses a broker URL that is not mqtts before connecting', async () => {
    const broker = eventBroker();
    await expect(pullLockEvents({
      url: 'mqtt://broker.test:1883', username: 'u', password: 'p', connectImpl: broker.connectImpl, onEvent: async () => undefined,
    })).rejects.toThrow();
    expect(broker.connectImpl).not.toHaveBeenCalled();
  });
});

describe('pullLockEvents messages', () => {
  it('delivers messages queued before and after SUBACK and acknowledges each only after its handler', async () => {
    for (const beforeSuback of [true, false]) {
      const broker = eventBroker([message('{"n":1}'), message('{"n":2}')], {beforeSuback});
      const seen: string[] = [];
      const acksAtCall: number[] = [];
      const events = await pull(broker.connectImpl, async (topic, payload) => {
        expect(topic).toBe(TOPIC);
        acksAtCall.push(broker.received.filter(packet => packet.type === 4).length);
        await wait(20); // the broker could ack early if the client did not wait
        expect(broker.received.filter(packet => packet.type === 4).length).toBe(acksAtCall.at(-1));
        seen.push(payload);
      });
      expect(seen).toEqual(['{"n":1}', '{"n":2}']);
      expect(events).toEqual([{topic: TOPIC, payload: '{"n":1}'}, {topic: TOPIC, payload: '{"n":2}'}]);
      expect(acksAtCall).toEqual([0, 1]); // the first ack exists only once the second handler runs
      const acked = broker.received.filter(packet => packet.type === 4);
      expect(acked.map(packet => Array.from(packet.raw))).toEqual([[0x40, 2, 0, 100], [0x40, 2, 0, 101]]);
      expect(broker.pending()).toEqual([]);
    }
  });

  it('does not send a PUBACK until the handler resolves', async () => {
    const broker = eventBroker([message('{}')]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const run = pull(broker.connectImpl, () => gate);
    await wait(250); // well past the quiet period: the pull must keep waiting for the handler
    expect(broker.received.filter(packet => packet.type === 4)).toHaveLength(0);
    release();
    expect(await run).toHaveLength(1);
    expect(broker.received.filter(packet => packet.type === 4)).toHaveLength(1);
  });

  it('leaves a message unacknowledged when its handler throws, and redelivers it on the next pull', async () => {
    const broker = eventBroker([message('{"n":1}'), message('{"n":2}'), message('{"n":3}')]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const events = await pull(broker.connectImpl, async (_topic, payload) => {
      if (payload === '{"n":2}') throw new Error(`db down ${SECRET_PAYLOAD}`);
    });
    expect(events.map(event => event.payload)).toEqual(['{"n":1}', '{"n":3}']);
    expect(broker.received.filter(packet => packet.type === 4).map(packet => packet.raw[3])).toEqual([100, 102]);
    expect(broker.pending().map(entry => entry.payload)).toEqual(['{"n":2}']);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET_PAYLOAD);

    const again = await pull(broker.connectImpl);
    expect(again.map(event => event.payload)).toEqual(['{"n":2}']);
    expect(broker.pending()).toEqual([]);
    expect(broker.connectImpl).toHaveBeenCalledTimes(2);
  });

  it('treats a handler that never finishes as a failure instead of hanging', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
    try {
      const broker = eventBroker([message('{}')]);
      const run = pull(broker.connectImpl, () => new Promise<void>(() => undefined), {budgetMs: 8000, quietMs: 50});
      await vi.advanceTimersByTimeAsync(5000);
      expect(await run).toEqual([]);
      expect(broker.received.filter(packet => packet.type === 4)).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('accepts QoS 0 messages without acknowledging them', async () => {
    const broker = eventBroker([message('{"q":0}', {qos: 0})]);
    const events = await pull(broker.connectImpl);
    expect(events).toEqual([{topic: TOPIC, payload: '{"q":0}'}]);
    expect(broker.received.filter(packet => packet.type === 4)).toHaveLength(0);
  });

  it('skips MQTT 5 properties before the payload and keeps UTF-8 intact', async () => {
    const userProperty = [0x26, 0, 1, 0x6b, 0, 3, 0x76, 0x61, 0x6c]; // "k" = "val"
    const properties = [0x01, 1, 0x02, 0, 0, 0x0e, 0x10, 0x03, 0, 4, 0x6a, 0x73, 0x6f, 0x6e, ...userProperty]; // format, expiry, content type
    const text = '{"reason":"café ✓"}';
    const broker = eventBroker([message(text, {properties}), message('{"p":2}', {properties: [0x01, 1]})]);
    const events = await pull(broker.connectImpl);
    expect(events.map(event => event.payload)).toEqual([text, '{"p":2}']);
  });

  it('handles a 2-byte property length and large payloads', async () => {
    const big = JSON.stringify({pad: 'x'.repeat(40_000)});
    const user = [0x26, 0, 1, 0x6b, 0, 200, ...new Array(200).fill(0x61)]; // 0x26 + 2 + 1 + 2 + 200 bytes
    const broker = eventBroker([message(big, {properties: [...user, ...user]})]);
    expect((await pull(broker.connectImpl))[0]!.payload).toBe(big);
  });

  it('reassembles packets split across chunks, byte by byte', async () => {
    const broker = eventBroker([message('{"n":1}'), message('{"n":2}')], {chunk: 1});
    const events = await pull(broker.connectImpl);
    expect(events.map(event => event.payload)).toEqual(['{"n":1}', '{"n":2}']);
    expect(broker.pending()).toEqual([]);
  });

  it('handles several packets arriving in one chunk', async () => {
    const broker = eventBroker([message('{"n":1}'), message('{"n":2}'), message('{"n":3}')], {chunk: 100_000});
    expect((await pull(broker.connectImpl)).map(event => event.payload)).toEqual(['{"n":1}', '{"n":2}', '{"n":3}']);
  });

  it('fails on an oversized packet and on a malformed PUBLISH', async () => {
    const huge = eventBroker([message('x'.repeat(70_000))]);
    expect((await failure(pull(huge.connectImpl))).reason).toBe('broker_protocol');
    expect(huge.sockets[0]!.closed).toBe(true);

    const truncated = eventBroker([], {trailer: Uint8Array.from([0x30, 3, 0, 9, 0x61])}); // topic longer than the packet
    expect((await failure(pull(truncated.connectImpl))).reason).toBe('broker_protocol');
  });

  it('ignores a stray PINGRESP and refuses other unexpected packet types', async () => {
    const ping = eventBroker([message('{}')], {trailer: Uint8Array.from([0xd0, 0])});
    expect(await pull(ping.connectImpl)).toHaveLength(1);
    const odd = eventBroker([], {trailer: Uint8Array.from([0x20, 3, 0, 0, 0])}); // a second CONNACK
    expect((await failure(pull(odd.connectImpl))).reason).toBe('broker_protocol');
  });
});

describe('pullLockEvents session and time limits', () => {
  it('returns what was processed when another connection takes the session over (DISCONNECT 0x8E)', async () => {
    const broker = eventBroker([message('{"n":1}')], {trailer: disconnectFromBroker(0x8e)});
    const events = await pull(broker.connectImpl);
    expect(events.map(event => event.payload)).toEqual(['{"n":1}']);
    expect(broker.types()).toEqual([1, 8, 4]); // no DISCONNECT is sent into a session the broker ended
    expect(broker.sockets[0]!.closed).toBe(true);
  });

  it('returns quietly when the broker drops the socket after subscribing', async () => {
    const broker = eventBroker([message('{"n":1}')], {closeAfter: true});
    expect((await pull(broker.connectImpl)).map(event => event.payload)).toEqual(['{"n":1}']);
    expect(broker.sockets[0]!.closed).toBe(true);
  });

  it('ends after the quiet period when nothing arrives', async () => {
    const broker = eventBroker();
    const started = Date.now();
    expect(await pull(broker.connectImpl, undefined, {quietMs: 120, budgetMs: 5000})).toEqual([]);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(elapsed).toBeLessThan(1500);
  });

  it('stops at the budget even if the broker keeps talking', async () => {
    const broker = eventBroker([], {trickleEveryMs: 20});
    const started = Date.now();
    const events = await pull(broker.connectImpl, undefined, {quietMs: 400, budgetMs: 300});
    broker.stop();
    const elapsed = Date.now() - started;
    expect(events.length).toBeGreaterThan(2);
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(1200);
    expect(broker.sockets[0]!.closed).toBe(true);
    expect(broker.types().at(-1)).toBe(14); // still disconnects cleanly
  });

  it('leaves messages that were read but not yet handled unacknowledged', async () => {
    const broker = eventBroker([message('{"n":1}'), message('{"n":2}')]);
    let calls = 0;
    const events = await pull(broker.connectImpl, async () => {
      calls += 1;
      if (calls === 1) await wait(150); // longer than the 100 ms budget
    }, {budgetMs: 100, quietMs: 50});
    expect(events).toHaveLength(1);
    expect(broker.pending().map(entry => entry.payload)).toEqual(['{"n":2}']);
  });

  it('never puts the password or a payload in an error or in console output', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(name => vi.spyOn(console, name).mockImplementation(() => undefined));
    const errors: GrantDeliveryFailed[] = [];
    for (const script of [{connack: connack(0x86)}, {connack: connack(0x80)}, {suback: suback(0x87)}]) {
      errors.push(await failure(pull(eventBroker([message(SECRET_PAYLOAD)], script).connectImpl)));
    }
    const leaky: MqttSocketFactory = async () => { throw new Error(`connect failed with ${PASSWORD}`); };
    errors.push(await failure(pull(leaky)));
    await pull(eventBroker([message(SECRET_PAYLOAD)]).connectImpl, async () => { throw new Error(PASSWORD); });
    for (const error of errors) expect(`${error.message} ${error.reason} ${error.stack}`).not.toContain(PASSWORD);
    for (const spy of spies) {
      const logged = JSON.stringify(spy.mock.calls);
      expect(logged).not.toContain(PASSWORD);
      expect(logged).not.toContain(SECRET_PAYLOAD);
    }
  });
});

describe('lock event puller throttle', () => {
  const options = (connectImpl: MqttSocketFactory, minIntervalMs: number) => ({
    url: URL, username: 'worker', password: PASSWORD, connectImpl, quietMs: 60, budgetMs: 1000, minIntervalMs,
  });

  it('shares one pull among concurrent callers and skips a pull that comes too soon', async () => {
    const broker = eventBroker([message('{"n":1}')]);
    const puller = createLockEventPuller(options(broker.connectImpl, 200));
    const handled: string[] = [];
    const [first, second] = await Promise.all([
      puller.pull(async (_t, payload) => { handled.push(payload); }),
      puller.pull(async () => { handled.push('second handler must not run'); }),
    ]);
    expect([first, second]).toEqual([1, 1]);
    expect(handled).toEqual(['{"n":1}']);
    expect(broker.connectImpl).toHaveBeenCalledTimes(1);

    expect(await puller.pull(async () => undefined)).toBe(0); // within 200 ms of the last start
    expect(broker.connectImpl).toHaveBeenCalledTimes(1);

    await wait(220);
    broker.enqueue(message('{"n":2}'));
    expect(await puller.pull(async () => undefined)).toBe(1);
    expect(broker.connectImpl).toHaveBeenCalledTimes(2);
  });

  it('lets the next caller retry after a failed pull', async () => {
    const broker = eventBroker([], {connack: connack(0x86)});
    const puller = createLockEventPuller(options(broker.connectImpl, 0));
    await expect(puller.pull(async () => undefined)).rejects.toBeInstanceOf(GrantDeliveryFailed);
    await expect(puller.pull(async () => undefined)).rejects.toBeInstanceOf(GrantDeliveryFailed);
    expect(broker.connectImpl).toHaveBeenCalledTimes(2);
  });

  it('builds from the Worker settings only when all three MQTT values are valid', async () => {
    const {lockEventPuller} = await import('../src/lock-events.ts');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const env = {SUPABASE_URL: 'https://x.supabase.co'};
    expect(lockEventPuller(env)).toBeNull();
    expect(lockEventPuller({...env, MQTT_BROKER_URL: URL, MQTT_USERNAME: 'worker'})).toBeNull();
    const built = lockEventPuller({...env, MQTT_BROKER_URL: URL, MQTT_USERNAME: 'worker', MQTT_PASSWORD: PASSWORD});
    expect(built).not.toBeNull();
    expect(lockEventPuller({...env, MQTT_BROKER_URL: URL, MQTT_USERNAME: 'worker', MQTT_PASSWORD: PASSWORD})).toBe(built);
    expect(lockEventPuller({...env, MQTT_BROKER_URL: 'mqtt://broker.test:1883', MQTT_USERNAME: 'w', MQTT_PASSWORD: PASSWORD})).toBeNull();
    expect(JSON.stringify(error.mock.calls)).not.toContain(PASSWORD);
  });
});
