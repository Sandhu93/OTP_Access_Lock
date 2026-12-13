/** Pulls lock results from the MQTT broker on demand, so confirmation does not depend on an EMQX
 * rule forwarding them (see worker/README.md, "Lock confirmation without an EMQX rule").
 *
 * A Worker cannot hold a long-lived MQTT connection, so the app's status poll triggers a short
 * pull instead. Per isolate: at most one pull runs at a time (callers arriving meanwhile share it)
 * and a new one starts no sooner than `minIntervalMs` after the previous one began. */
import type {Env} from './env.ts';
import {EVENTS_CLIENT_ID, parseBrokerUrl, pullLockEvents, type MqttSocketFactory} from './mqtt.ts';

export interface LockEventPuller {
  /** Resolves with how many events were handled (0 when throttled). `onEvent` of a caller that
   * joins a pull already in flight is not used: the first caller's handler serves them all. */
  pull(onEvent: (topic: string, payload: string) => Promise<void>): Promise<number>;
}

export interface LockEventPullerOptions {
  url: string;
  username: string;
  password: string;
  clientId?: string;
  budgetMs?: number;
  quietMs?: number;
  minIntervalMs?: number;
  connectImpl?: MqttSocketFactory;
}

const MIN_INTERVAL_MS = 1500;

export function createLockEventPuller(options: LockEventPullerOptions): LockEventPuller {
  parseBrokerUrl(options.url); // a bad URL is a configuration error
  const minInterval = options.minIntervalMs ?? MIN_INTERVAL_MS;
  let inFlight: Promise<number> | null = null;
  let lastStartedAt = Number.NEGATIVE_INFINITY;

  return {
    pull(onEvent) {
      if (inFlight) return inFlight;
      if (Date.now() - lastStartedAt < minInterval) return Promise.resolve(0);
      lastStartedAt = Date.now();
      const run = pullLockEvents({
        url: options.url,
        username: options.username,
        password: options.password,
        clientId: options.clientId,
        budgetMs: options.budgetMs,
        quietMs: options.quietMs,
        connectImpl: options.connectImpl,
        onEvent,
      }).then(events => events.length);
      inFlight = run;
      const clear = () => { if (inFlight === run) inFlight = null; };
      run.then(clear, clear);
      return run;
    },
  };
}

let cache: {fingerprint: string; puller: LockEventPuller | null} | null = null;

/** The isolate-wide puller for the Worker's MQTT settings, or null unless all three are set and
 * valid. Reused while the settings are unchanged, which is what makes the throttle per isolate. */
export function lockEventPuller(env: Env): LockEventPuller | null {
  const fingerprint = JSON.stringify([env.MQTT_BROKER_URL, env.MQTT_USERNAME, env.MQTT_PASSWORD]);
  if (cache?.fingerprint !== fingerprint) {
    let puller: LockEventPuller | null = null;
    if (env.MQTT_BROKER_URL && env.MQTT_USERNAME && env.MQTT_PASSWORD) {
      try {
        puller = createLockEventPuller({
          url: env.MQTT_BROKER_URL, username: env.MQTT_USERNAME, password: env.MQTT_PASSWORD, clientId: EVENTS_CLIENT_ID,
        });
      } catch {
        console.error(JSON.stringify({event: 'lock_events.invalid_config', setting: 'MQTT_BROKER_URL'}));
      }
    }
    cache = {fingerprint, puller};
  }
  return cache.puller;
}
