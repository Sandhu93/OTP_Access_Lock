/** Lock results forwarded by the MQTT broker's rule engine (docs/DEVICE_MQTT_PROTOCOL.md), or pulled
 * from the broker by the Worker itself (src/lock-events.ts). Both paths run `processLockEvent`.
 *
 * This reports status only: it can move a request to `actuated` or `aborted`, never issue or open
 * anything. The webhook caller is authenticated by a shared secret. The tenant and locker come from
 * the topic, so the broker's authorization rules must let a lock publish only under its own topics. */
import {constantTimeEqual} from '../encoding.ts';
import type {Sql} from '../db.ts';
import {ApiError, isUuid, json, readJson} from '../http.ts';
import type {Router} from '../router.ts';
import {recordLockGrantResult} from '../services.ts';

const EVENTS_TOPIC = /^locks\/([^/]+)\/([^/]+)\/events$/;

export type LockEventOutcome =
  /** The topic is not `locks/{tenant uuid}/{locker uuid}/events`. */
  | 'invalid_topic'
  /** Not a grant result (or not JSON): acknowledged and dropped. */
  | 'ignored'
  /** A result without a usable grant ID, so it cannot be matched to a request. */
  | 'unmatched'
  /** Matched a grant for that locker and applied. */
  | 'recorded'
  /** A well-formed result for a grant this locker does not have. */
  | 'not_recorded';

/** Applies one lock event, however it arrived. Idempotent: `recordLockGrantResult` only ever moves a
 * request forward from lock-reported results, so webhook retries, broker redelivery and the two
 * paths running together are harmless. */
export async function processLockEvent(sql: Sql, topicValue: unknown, payload: unknown): Promise<LockEventOutcome> {
  const topic = typeof topicValue === 'string' ? EVENTS_TOPIC.exec(topicValue) : null;
  const [, tenantId, lockerId] = topic ?? [];
  if (!isUuid(tenantId) || !isUuid(lockerId)) return 'invalid_topic';

  // Anything else the lock may publish is acknowledged, so the broker does not retry it.
  const event = lockEvent(payload);
  if (!event) return 'ignored';

  const accepted = event.event_type === 'unlock_grant_accepted';
  const reason = String(event.reason ?? '').slice(0, 64);
  // Rejections before signature verification carry no grant ID, so they cannot be matched.
  if (!isUuid(event.grant_id)) {
    console.warn(JSON.stringify({event: 'lock.unmatched_result', locker_id: lockerId, accepted, reason}));
    return 'unmatched';
  }
  const status = await recordLockGrantResult(
    sql, tenantId.toLowerCase(), lockerId.toLowerCase(), event.grant_id.toLowerCase(), accepted, reason);
  return status !== null ? 'recorded' : 'not_recorded';
}

export function registerBrokerRoutes(router: Router): void {
  router.on('POST', '/api/v1/broker/lock-events', async (request, deps) => {
    const secret = deps.config.lockEventSecret;
    if (!secret) throw new ApiError(503, 'Lock events are not configured.', 'not_configured');
    if (!constantTimeEqual(request.headers.get('authorization') ?? '', `Bearer ${secret}`)) {
      throw new ApiError(401, 'Authentication is required.', 'not_authenticated');
    }

    const body = await readJson(request);
    const outcome = await processLockEvent(deps.sql, body.topic, body.payload);
    if (outcome === 'invalid_topic') throw new ApiError(400, 'not a lock events topic', 'invalid_request');
    return json(200, {recorded: outcome === 'recorded'});
  });
}

/** The payload arrives as JSON text or, if the rule's body template inlines it, as an object. */
function lockEvent(payload: unknown): {event_type: string; grant_id?: unknown; reason?: unknown} | null {
  let value = payload;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object') return null;
  const event = value as {event_type?: unknown; grant_id?: unknown; reason?: unknown};
  if (event.event_type !== 'unlock_grant_accepted' && event.event_type !== 'unlock_grant_rejected') return null;
  return event as {event_type: string; grant_id?: unknown; reason?: unknown};
}
