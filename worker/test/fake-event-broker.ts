/** An in-memory MQTT 5 broker that keeps a persistent session: it queues messages for the Worker's
 * `worker-events` client and redelivers whatever has not been PUBACKed on the next connect. */
import {vi} from 'vitest';
import type {MqttSocket, MqttSocketFactory} from '../src/mqtt.ts';

export interface RawPacket {
  type: number;
  flags: number;
  body: Uint8Array;
  raw: Uint8Array;
}

export function parsePackets(bytes: Uint8Array): RawPacket[] {
  const out: RawPacket[] = [];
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

const bytes = (...parts: number[][]) => Uint8Array.from(parts.flat());

function varint(value: number): number[] {
  const out: number[] = [];
  do {
    let digit = value % 128;
    value = Math.floor(value / 128);
    if (value > 0) digit |= 0x80;
    out.push(digit);
  } while (value > 0);
  return out;
}

const str = (text: string) => {
  const encoded = [...new TextEncoder().encode(text)];
  return [encoded.length >> 8, encoded.length & 0xff, ...encoded];
};

export const connack = (reason = 0, sessionPresent = 0) => bytes([0x20, 3, sessionPresent, reason, 0]);
export const suback = (reason = 1, packetId = 1) => bytes([0x90, 4, packetId >> 8, packetId & 0xff, 0, reason]);
export const disconnectFromBroker = (reason: number) => bytes([0xe0, 2, reason, 0]);

export interface QueuedMessage {
  topic: string;
  payload: string;
  /** Default 1. */
  qos?: 0 | 1;
  /** Raw MQTT 5 properties, already encoded. */
  properties?: number[];
}

export function publishFromBroker(message: QueuedMessage, packetId: number, dup = false): Uint8Array {
  const qos = message.qos ?? 1;
  const props = message.properties ?? [];
  const payload = [...new TextEncoder().encode(message.payload)];
  const body = [...str(message.topic), ...(qos > 0 ? [packetId >> 8, packetId & 0xff] : []), ...varint(props.length), ...props, ...payload];
  return bytes([0x30 | (qos << 1) | (dup ? 0x08 : 0)], varint(body.length), body);
}

export interface EventBrokerScript {
  connack?: Uint8Array | null; // null: never answer
  suback?: Uint8Array | null; // null: never answer
  /** Send queued messages before SUBACK (a resumed session) instead of after it. */
  beforeSuback?: boolean;
  /** Split every write to the client into pieces of at most this many bytes. */
  chunk?: number;
  /** Sent right after the queued messages, e.g. a takeover DISCONNECT. */
  trailer?: Uint8Array;
  /** Close the socket after the queued messages and trailer. */
  closeAfter?: boolean;
  /** Keep sending a new message every N ms after SUBACK (a busy broker). */
  trickleEveryMs?: number;
}

/** `connectImpl` opens a NEW socket on every call, all sharing one session queue. */
export function eventBroker(initial: QueuedMessage[] = [], script: EventBrokerScript = {}) {
  let nextPacketId = 100;
  const queue: {message: QueuedMessage; packetId: number; sent: boolean}[] = [];
  const enqueue = (message: QueuedMessage) => queue.push({message, packetId: nextPacketId++, sent: false});
  initial.forEach(enqueue);

  const received: RawPacket[] = [];
  const sockets: {closed: boolean; ended: boolean}[] = [];
  const timers: ReturnType<typeof setInterval>[] = [];

  const connectImpl: MqttSocketFactory = vi.fn((): MqttSocket => {
    const state = {closed: false, ended: false};
    sockets.push(state);
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const send = (data: Uint8Array) => {
      if (state.closed) return;
      const size = script.chunk ?? data.length;
      for (let at = 0; at < data.length; at += size) controller.enqueue(data.slice(at, at + size));
    };
    const flush = () => {
      for (const entry of queue) {
        if (entry.sent) continue; // unacknowledged ones are resent only on the NEXT connection
        send(publishFromBroker(entry.message, entry.packetId, false));
        entry.sent = true;
      }
    };
    const end = () => {
      state.ended = true;
      try { controller.close(); } catch { /* already closed */ }
    };
    // A new connection resumes the session: everything not acknowledged is redelivered.
    for (const entry of queue) entry.sent = false;
    return {
      readable: new ReadableStream<Uint8Array>({start(c) { controller = c; }}),
      writable: new WritableStream<Uint8Array>({
        write(chunk) {
          for (const packet of parsePackets(chunk)) {
            received.push(packet);
            if (packet.type === 1 && script.connack !== null) {
              send(script.connack ?? connack(0, 1));
              if (!script.beforeSuback) continue;
              flush();
            }
            if (packet.type === 8 && script.suback !== null) {
              if (script.beforeSuback) {
                send(script.suback ?? suback());
              } else {
                send(script.suback ?? suback());
                flush();
              }
              if (script.trailer) send(script.trailer);
              if (script.trickleEveryMs) {
                const timer = setInterval(() => {
                  if (state.closed) { clearInterval(timer); return; }
                  enqueue({topic: 'locks/x/y/events', payload: '{}'});
                  flush();
                }, script.trickleEveryMs);
                timers.push(timer);
              }
              if (script.closeAfter) end();
            }
            if (packet.type === 4) {
              const id = (packet.body[0]! << 8) | packet.body[1]!;
              const at = queue.findIndex(entry => entry.packetId === id);
              if (at >= 0) queue.splice(at, 1);
            }
          }
        },
      }),
      opened: Promise.resolve(),
      close() {
        state.closed = true;
        try { controller.close(); } catch { /* already closed */ }
      },
    };
  });

  return {
    connectImpl,
    received,
    sockets,
    enqueue,
    /** Messages the broker still holds because the client never acknowledged them. */
    pending: () => queue.map(entry => entry.message),
    stop: () => timers.forEach(clearInterval),
    types: () => received.map(packet => packet.type),
  };
}
