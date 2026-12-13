/** A minimal MQTT 5 client that publishes ONE QoS 1 message and waits for the broker's PUBACK.
 *
 * It exists because the EMQX Serverless REST API may be unavailable. It uses Cloudflare Workers TCP
 * sockets with direct TLS (`secureTransport: 'on'`): the platform verifies the broker's certificate
 * and this module never offers a way to turn that off. No password, payload or broker byte is ever
 * written to a log or an error message. */
import {utf8} from './encoding.ts';
import {GrantDeliveryFailed} from './grants.ts';

/** What this client needs from a socket: the Workers `Socket` satisfies it, and tests fake it. */
export interface MqttSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  /** Resolves when the connection (and TLS handshake) is up; absent on simple fakes. */
  opened?: Promise<unknown>;
  close(): Promise<void> | void;
}

export type MqttSocketFactory = (host: string, port: number) => Promise<MqttSocket> | MqttSocket;

export interface MqttPublishOptions {
  /** `mqtts://host[:port]`; any other scheme is refused. */
  url: string;
  username: string;
  password: string;
  topic: string;
  /** Sent as its exact UTF-8 bytes. */
  payload: string;
  /** Overall deadline for connect, TLS, CONNACK and PUBACK. At most 8000. */
  timeoutMs?: number;
  connectImpl?: MqttSocketFactory;
}

export const MQTT_DEADLINE_MS = 8000;
const KEEPALIVE_SECONDS = 30;
const MAX_PACKET_BYTES = 64 * 1024;
const PACKET_ID = 1;
const DISCONNECT_GRACE_MS = 500;

const CONNECT = 1;
const CONNACK = 2;
const PUBLISH = 3;
const PUBACK = 4;
const PINGRESP = 13;
const DISCONNECT = 14;

/** Parses `mqtts://host[:port]`. Throws a plain Error (a configuration mistake, not a delivery
 * failure); the message never contains the input. */
export function parseBrokerUrl(url: string): {host: string; port: number} {
  const match = /^mqtts:\/\/([A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?)(?::(\d{1,5}))?\/?$/.exec(url.trim());
  if (!match) throw new Error('MQTT_BROKER_URL must look like mqtts://host:8883');
  const port = match[3] === undefined ? 8883 : Number(match[3]);
  if (port < 1 || port > 65535) throw new Error('MQTT_BROKER_URL has an invalid port');
  return {host: match[1]!, port};
}

function variableInt(value: number): number[] {
  const out: number[] = [];
  do {
    let digit = value % 128;
    value = Math.floor(value / 128);
    if (value > 0) digit |= 0x80;
    out.push(digit);
  } while (value > 0);
  return out;
}

function mqttString(text: string): number[] {
  const bytes = utf8(text);
  if (bytes.length > 0xffff) throw new Error('MQTT string too long');
  return [bytes.length >> 8, bytes.length & 0xff, ...bytes];
}

function packet(firstByte: number, body: Uint8Array | number[]): Uint8Array {
  const remaining = variableInt(body.length);
  const out = new Uint8Array(1 + remaining.length + body.length);
  out[0] = firstByte;
  out.set(remaining, 1);
  out.set(body, 1 + remaining.length);
  return out;
}

export interface ConnectOptions {
  /** Default true. False resumes the broker's stored session for this client id. */
  cleanStart?: boolean;
  /** Session Expiry Interval property (0x11); omitted when undefined. */
  sessionExpirySeconds?: number;
}

export function connectPacket(clientId: string, username: string, password: string, options: ConnectOptions = {}): Uint8Array {
  const passwordBytes = utf8(password);
  if (passwordBytes.length > 0xffff) throw new Error('MQTT password too long');
  const properties: number[] = [];
  if (options.sessionExpirySeconds !== undefined) {
    const seconds = options.sessionExpirySeconds >>> 0;
    properties.push(0x11, (seconds >>> 24) & 0xff, (seconds >>> 16) & 0xff, (seconds >>> 8) & 0xff, seconds & 0xff);
  }
  return packet(CONNECT << 4, [
    0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, // protocol name "MQTT"
    5, // protocol level 5
    0xc0 | ((options.cleanStart ?? true) ? 0x02 : 0), // username + password (+ clean start)
    KEEPALIVE_SECONDS >> 8, KEEPALIVE_SECONDS & 0xff,
    ...variableInt(properties.length), ...properties,
    ...mqttString(clientId),
    ...mqttString(username),
    passwordBytes.length >> 8, passwordBytes.length & 0xff, ...passwordBytes,
  ]);
}

export function publishPacket(topic: string, payload: Uint8Array): Uint8Array {
  const head = [...mqttString(topic), PACKET_ID >> 8, PACKET_ID & 0xff, 0 /* no properties */];
  const body = new Uint8Array(head.length + payload.length);
  body.set(head, 0);
  body.set(payload, head.length);
  return packet((PUBLISH << 4) | 0x02, body); // QoS 1, not retained, not a duplicate
}

const DISCONNECT_PACKET = new Uint8Array([DISCONNECT << 4, 0]);

interface Packet {
  type: number;
  /** The low nibble of the first byte (PUBLISH: dup, QoS, retain). */
  flags: number;
  body: Uint8Array;
}

/** Accumulates socket chunks (TCP may split or join packets at any byte) and yields whole packets. */
class PacketReader {
  private buffer = new Uint8Array(0);
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  /** A read that timed out in `nextWithin` stays pending, so no chunk is ever dropped. */
  private pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  async next(): Promise<Packet> {
    return (await this.nextWithin(undefined))!;
  }

  /** The next whole packet, or null if none arrived within `timeoutMs` (undefined: wait forever). */
  async nextWithin(timeoutMs: number | undefined): Promise<Packet | null> {
    const until = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;
    for (;;) {
      const parsed = this.tryParse();
      if (parsed) return parsed;
      this.pending ??= this.reader.read();
      let result: ReadableStreamReadResult<Uint8Array> | null;
      if (until === Infinity) {
        result = await this.pending;
      } else {
        let timer: ReturnType<typeof setTimeout> | undefined;
        result = await Promise.race([
          this.pending,
          new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), Math.max(until - Date.now(), 0)); }),
        ]);
        clearTimeout(timer);
      }
      if (result === null) return null;
      this.pending = undefined;
      const {done, value} = result;
      if (done) throw new GrantDeliveryFailed('broker_unreachable', 'the broker closed the connection');
      if (value && value.length > 0) {
        const joined = new Uint8Array(this.buffer.length + value.length);
        joined.set(this.buffer, 0);
        joined.set(value, this.buffer.length);
        this.buffer = joined;
      }
    }
  }

  private tryParse(): Packet | null {
    if (this.buffer.length < 2) return null;
    let length = 0;
    let multiplier = 1;
    let index = 1;
    for (;;) {
      if (index >= this.buffer.length) return null; // the length itself is still arriving
      const digit = this.buffer[index]!;
      length += (digit & 0x7f) * multiplier;
      index += 1;
      if ((digit & 0x80) === 0) break;
      multiplier *= 128;
      if (index > 4) throw new GrantDeliveryFailed('broker_protocol', 'the broker sent a malformed packet');
    }
    if (length > MAX_PACKET_BYTES) throw new GrantDeliveryFailed('broker_protocol', 'the broker sent an oversized packet');
    if (this.buffer.length < index + length) return null;
    const type = this.buffer[0]! >> 4;
    const flags = this.buffer[0]! & 0x0f;
    const body = this.buffer.slice(index, index + length);
    this.buffer = this.buffer.slice(index + length);
    return {type, flags, body};
  }

  cancel(): void {
    this.reader.cancel().catch(() => undefined);
  }
}

function hex2(value: number): string {
  return value.toString(16).padStart(2, '0');
}

/** The next packet that matters: keepalive replies are skipped, anything else unexpected fails. */
async function expect(reader: PacketReader, wanted: number): Promise<Uint8Array> {
  for (;;) {
    const received = await reader.next();
    if (received.type === wanted) return received.body;
    if (received.type === PINGRESP) continue;
    if (received.type === DISCONNECT) throw new GrantDeliveryFailed('broker_disconnected', 'the broker ended the session');
    throw new GrantDeliveryFailed('broker_protocol', `the broker sent packet type ${received.type} unexpectedly`);
  }
}

/** Connects, publishes `payload` to `topic` at QoS 1, and resolves only when the broker returns a
 * PUBACK with reason success. Throws GrantDeliveryFailed otherwise. */
export async function mqttPublishQos1(options: MqttPublishOptions): Promise<void> {
  const {host, port} = parseBrokerUrl(options.url);
  const deadline = Math.min(options.timeoutMs ?? MQTT_DEADLINE_MS, MQTT_DEADLINE_MS);
  const connect = options.connectImpl ?? defaultConnect;
  const clientId = `worker-grant-${randomHex(4)}`;
  // Build the packets first so a bad input fails before any connection is made.
  const connectBytes = connectPacket(clientId, options.username, options.password);
  const publishBytes = publishPacket(options.topic, utf8(options.payload));

  let socket: MqttSocket | undefined;
  let reader: PacketReader | undefined;
  let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  let connected = false;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const work = (async () => {
    try {
      socket = await connect(host, port);
      if (finished) { // the deadline passed while connecting
        closeQuietly(socket);
        return;
      }
      await socket.opened;
    } catch (error) {
      if (error instanceof GrantDeliveryFailed) throw error;
      throw new GrantDeliveryFailed('broker_unreachable', 'could not connect to the broker');
    }
    if (finished) return;
    connected = true;
    try {
      reader = new PacketReader(socket.readable);
      writer = socket.writable.getWriter();
      await writer.write(connectBytes);
      const connack = await expect(reader, CONNACK);
      const reasonCode = connack.length >= 2 ? connack[1]! : 0xff;
      if (reasonCode === 0x86 || reasonCode === 0x87) {
        throw new GrantDeliveryFailed('broker_auth', 'the broker refused the MQTT credentials');
      }
      if (reasonCode !== 0) throw new GrantDeliveryFailed('broker_refused', `the broker refused the connection (0x${hex2(reasonCode)})`);

      await writer.write(publishBytes);
      const puback = await expect(reader, PUBACK);
      if (puback.length < 2 || ((puback[0]! << 8) | puback[1]!) !== PACKET_ID) {
        throw new GrantDeliveryFailed('broker_protocol', 'the broker acknowledged a different packet');
      }
      const reason = puback.length > 2 ? puback[2]! : 0;
      if (reason === 0x00) return;
      if (reason === 0x10) throw new GrantDeliveryFailed('no_subscriber', 'the lock is not subscribed');
      throw new GrantDeliveryFailed(`broker_puback_0x${hex2(reason)}`, 'the broker did not accept the grant');
    } catch (error) {
      if (error instanceof GrantDeliveryFailed) throw error;
      throw new GrantDeliveryFailed('broker_unreachable', 'the connection to the broker failed');
    }
  })();
  // If the deadline wins the race, a late failure of `work` must not become an unhandled rejection.
  work.catch(() => undefined);

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(connected
        ? new GrantDeliveryFailed('broker_timeout', 'the broker did not answer in time')
        : new GrantDeliveryFailed('broker_unreachable', 'the broker could not be reached in time'));
    }, deadline);
  });

  try {
    await Promise.race([work, timeout]);
  } finally {
    finished = true;
    clearTimeout(timer);
    // Best effort and bounded: nothing here may hang or change the outcome.
    if (connected && writer) {
      let grace: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          writer.write(DISCONNECT_PACKET),
          new Promise(resolve => { grace = setTimeout(resolve, DISCONNECT_GRACE_MS); }),
        ]);
      } catch { /* the connection is already gone */ }
      clearTimeout(grace);
    }
    reader?.cancel();
    closeQuietly(socket);
  }
}

// --- Pulling lock events -------------------------------------------------------------------

const SUBSCRIBE = 8;
const SUBACK = 9;
export const EVENTS_FILTER = 'locks/+/+/events';
export const EVENTS_CLIENT_ID = 'worker-events';
export const EVENTS_SESSION_SECONDS = 3600;
const DEFAULT_PULL_BUDGET_MS = 2500;
const MAX_PULL_BUDGET_MS = 8000;
const QUIET_MS = 400;
const HANDLER_LIMIT_MS = 4000;
const SUBSCRIBE_PACKET_ID = 1;
const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface LockEvent {
  topic: string;
  payload: string;
}

export interface PullLockEventsOptions {
  url: string;
  username: string;
  password: string;
  /** A FIXED id: the broker keeps this client's session (and its unacknowledged QoS 1 messages)
   * between pulls. Two pulls with the same id at once take the session over from each other. */
  clientId?: string;
  /** Wall-clock limit for the whole pull, connect included. Default 2500, at most 8000. */
  budgetMs?: number;
  /** How long the broker must stay silent after SUBACK before the pull ends. Default 400. */
  quietMs?: number;
  /** Called once per message. The broker's PUBACK for a QoS 1 message is sent only after this
   * resolves; if it throws, the message stays unacknowledged and the broker redelivers it on the
   * next pull. It must be idempotent. */
  onEvent: (topic: string, payload: string) => Promise<void>;
  connectImpl?: MqttSocketFactory;
}

interface IncomingPublish {
  topic: string;
  payload: string;
  qos: number;
  packetId: number;
}

/** Parses a PUBLISH: flags, topic, packet id (QoS > 0), MQTT 5 properties (skipped), payload. */
function parseIncomingPublish(flags: number, body: Uint8Array): IncomingPublish {
  const malformed = () => new GrantDeliveryFailed('broker_protocol', 'the broker sent a malformed PUBLISH');
  const qos = (flags >> 1) & 0x03;
  if (qos === 3) throw malformed();
  if (body.length < 2) throw malformed();
  const topicLength = (body[0]! << 8) | body[1]!;
  let at = 2 + topicLength;
  if (at > body.length) throw malformed();
  const topic = new TextDecoder().decode(body.subarray(2, at));
  let packetId = 0;
  if (qos > 0) {
    if (at + 2 > body.length) throw malformed();
    packetId = (body[at]! << 8) | body[at + 1]!;
    at += 2;
  }
  let propertyLength = 0;
  let multiplier = 1;
  for (let count = 0; ; count += 1) {
    if (at >= body.length || count >= 4) throw malformed();
    const digit = body[at++]!;
    propertyLength += (digit & 0x7f) * multiplier;
    multiplier *= 128;
    if ((digit & 0x80) === 0) break;
  }
  if (at + propertyLength > body.length) throw malformed();
  at += propertyLength;
  return {topic, payload: new TextDecoder().decode(body.subarray(at)), qos, packetId};
}

/** Connects with a persistent session, subscribes to every lock's events topic at QoS 1, and hands
 * each message to `onEvent` until the broker has been quiet for `quietMs` after SUBACK or the
 * budget runs out. Resolves with the messages `onEvent` accepted.
 *
 * Failures to connect, authenticate or subscribe throw GrantDeliveryFailed. Once subscribed, the
 * broker ending the session (for example because another pull took the client id over, reason
 * 0x8E) or closing the socket is not an error: the result is whatever was processed so far. The
 * session is kept (the normal DISCONNECT carries no session expiry of 0), so anything not
 * acknowledged is redelivered next time. Payloads and the password are never logged. */
export async function pullLockEvents(options: PullLockEventsOptions): Promise<LockEvent[]> {
  const {host, port} = parseBrokerUrl(options.url);
  const clientId = options.clientId ?? EVENTS_CLIENT_ID;
  if (!CLIENT_ID.test(clientId)) throw new Error('the MQTT client id is invalid');
  const budget = Math.min(Math.max(options.budgetMs ?? DEFAULT_PULL_BUDGET_MS, 1), MAX_PULL_BUDGET_MS);
  const quiet = options.quietMs ?? QUIET_MS;
  const connect = options.connectImpl ?? defaultConnect;
  const startedAt = Date.now();
  const connectBytes = connectPacket(clientId, options.username, options.password, {
    cleanStart: false, sessionExpirySeconds: EVENTS_SESSION_SECONDS,
  });
  const subscribeBytes = packet((SUBSCRIBE << 4) | 0x02, [
    SUBSCRIBE_PACKET_ID >> 8, SUBSCRIBE_PACKET_ID & 0xff,
    0, // no properties
    ...mqttString(EVENTS_FILTER),
    0x01, // QoS 1; no-local, retain-as-published and retain-handling all 0
  ]);

  const processed: LockEvent[] = [];
  let socket: MqttSocket | undefined;
  let reader: PacketReader | undefined;
  let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  let finished = false;
  let connected = false;
  let streaming = false; // from CONNACK on, the read loop enforces the budget itself
  let brokerEnded = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const remaining = () => budget - (Date.now() - startedAt);

  const work = (async () => {
    try {
      socket = await connect(host, port);
      if (finished) {
        closeQuietly(socket);
        return;
      }
      await socket.opened;
    } catch (error) {
      if (error instanceof GrantDeliveryFailed) throw error;
      throw new GrantDeliveryFailed('broker_unreachable', 'could not connect to the broker');
    }
    if (finished) return;
    connected = true;
    reader = new PacketReader(socket.readable);
    writer = socket.writable.getWriter();
    try {
      await writer.write(connectBytes);
      const connack = await expect(reader, CONNACK);
      const reasonCode = connack.length >= 2 ? connack[1]! : 0xff;
      if (reasonCode === 0x86 || reasonCode === 0x87) {
        throw new GrantDeliveryFailed('broker_auth', 'the broker refused the MQTT credentials');
      }
      if (reasonCode !== 0) throw new GrantDeliveryFailed('broker_refused', `the broker refused the connection (0x${hex2(reasonCode)})`);
      streaming = true;
      await writer.write(subscribeBytes);

      let subscribed = false;
      for (;;) {
        // Before SUBACK only the budget limits the wait; after it, silence for `quiet` ends the pull.
        const wait = subscribed ? Math.min(quiet, remaining()) : remaining();
        if (wait <= 0 && subscribed) return;
        let received: Packet | null;
        try {
          received = await reader.nextWithin(Math.max(wait, 0));
        } catch (error) {
          if (error instanceof GrantDeliveryFailed && error.reason === 'broker_unreachable') {
            brokerEnded = true; // the socket closed (for instance a session takeover)
            return;
          }
          throw error;
        }
        if (received === null) {
          if (subscribed) return;
          throw new GrantDeliveryFailed('broker_timeout', 'the broker did not acknowledge the subscription in time');
        }
        if (received.type === PINGRESP) continue;
        if (received.type === DISCONNECT) {
          brokerEnded = true;
          return;
        }
        if (received.type === SUBACK) {
          const reason = subackReason(received.body);
          if (reason >= 0x80) throw new GrantDeliveryFailed('broker_subscribe_refused', `the broker refused the subscription (0x${hex2(reason)})`);
          subscribed = true;
          continue;
        }
        if (received.type !== PUBLISH) {
          throw new GrantDeliveryFailed('broker_protocol', `the broker sent packet type ${received.type} unexpectedly`);
        }
        const message = parseIncomingPublish(received.flags, received.body);
        if (message.qos === 2) throw new GrantDeliveryFailed('broker_protocol', 'the broker sent a QoS 2 message');
        if (!(await deliver(message))) continue;
        if (message.qos === 1) {
          try {
            await writer.write(pubackPacket(message.packetId));
          } catch {
            brokerEnded = true; // cannot acknowledge on a dead socket; the broker will redeliver
            return;
          }
        }
      }
    } catch (error) {
      if (error instanceof GrantDeliveryFailed) throw error;
      throw new GrantDeliveryFailed('broker_unreachable', 'the connection to the broker failed');
    }
  })();
  work.catch(() => undefined);

  /** Runs the caller's handler; false (no acknowledgement) if it throws or takes too long. */
  async function deliver(message: IncomingPublish): Promise<boolean> {
    let limit: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        options.onEvent(message.topic, message.payload),
        new Promise<never>((_, reject) => { limit = setTimeout(() => reject(new Error('handler timed out')), HANDLER_LIMIT_MS); }),
      ]);
    } catch (error) {
      console.warn(JSON.stringify({event: 'mqtt.event_not_acknowledged', error: error instanceof Error ? error.name : 'unknown'}));
      return false;
    } finally {
      clearTimeout(limit);
    }
    processed.push({topic: message.topic, payload: message.payload});
    return true;
  }

  // Connect and CONNACK are bounded by a hard timer; once streaming, the loop's own reads are.
  const hardLimit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      if (streaming) return;
      reject(connected
        ? new GrantDeliveryFailed('broker_timeout', 'the broker did not answer in time')
        : new GrantDeliveryFailed('broker_unreachable', 'the broker could not be reached in time'));
    }, budget);
  });
  hardLimit.catch(() => undefined);

  try {
    await Promise.race([work, hardLimit]);
    return processed;
  } finally {
    finished = true;
    clearTimeout(timer);
    if (connected && writer && !brokerEnded) {
      let grace: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          writer.write(DISCONNECT_PACKET), // normal disconnection: the session is kept
          new Promise(resolve => { grace = setTimeout(resolve, DISCONNECT_GRACE_MS); }),
        ]);
      } catch { /* the connection is already gone */ }
      clearTimeout(grace);
    }
    reader?.cancel();
    closeQuietly(socket);
  }
}

function pubackPacket(packetId: number): Uint8Array {
  return packet(PUBACK << 4, [packetId >> 8, packetId & 0xff]);
}

/** The first reason code of a SUBACK: packet id (2), properties (varint length + bytes), then codes. */
function subackReason(body: Uint8Array): number {
  let at = 2;
  let propertyLength = 0;
  let multiplier = 1;
  for (let count = 0; ; count += 1) {
    if (at >= body.length || count >= 4) return 0xff;
    const digit = body[at++]!;
    propertyLength += (digit & 0x7f) * multiplier;
    multiplier *= 128;
    if ((digit & 0x80) === 0) break;
  }
  at += propertyLength;
  return at < body.length ? body[at]! : 0xff;
}

function closeQuietly(socket: MqttSocket | undefined): void {
  try {
    Promise.resolve(socket?.close()).catch(() => undefined);
  } catch { /* already closed */ }
}

function randomHex(byteCount: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteCount));
  return Array.from(bytes, hex2).join('');
}

/** Workers outbound TCP with direct TLS. `cloudflare:sockets` exists only in workerd, so it is
 * imported lazily and Node-based tests never load it. */
async function defaultConnect(host: string, port: number): Promise<MqttSocket> {
  const {connect} = await import('cloudflare:sockets');
  return connect({hostname: host, port}, {secureTransport: 'on', allowHalfOpen: false}) as unknown as MqttSocket;
}
