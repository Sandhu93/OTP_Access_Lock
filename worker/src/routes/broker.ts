/** Lock results forwarded by the MQTT broker's rule engine (docs/DEVICE_MQTT_PROTOCOL.md).
 *
 * This reports status only: it can move a request to `actuated` or `aborted`, never issue or open
 * anything. The caller is authenticated by a shared secret. The tenant and locker come from the
 * topic, so the broker's authorization rules must let a lock publish only under its own topics. */
import {constantTimeEqual} from '../encoding.ts';
import {ApiError, isUuid, json, readJson} from '../http.ts';
import type {Router} from '../router.ts';
import {recordLockGrantResult} from '../services.ts';

const EVENTS_TOPIC = /^locks\/([^/]+)\/([^/]+)\/events$/;

export function registerBrokerRoutes(router: Router): void {
  router.on('POST', '/api/v1/broker/lock-events', async (request, deps) => {
    const secret = deps.config.lockEventSecret;
    if (!secret) throw new ApiError(503, 'Lock events are not configured.', 'not_configured');
    if (!constantTimeEqual(request.headers.get('authorization') ?? '', `Bearer ${secret}`)) {
      throw new ApiError(401, 'Authentication is required.', 'not_authenticated');
    }

    const body = await readJson(request);
    const topic = typeof body.topic === 'string' ? EVENTS_TOPIC.exec(body.topic) : null;
    const [, tenantId, lockerId] = topic ?? [];
    if (!isUuid(tenantId) || !isUuid(lockerId)) throw new ApiError(400, 'not a lock events topic', 'invalid_request');

    // Anything else the lock may publish is acknowledged, so the broker does not retry it.
    const event = lockEvent(body.payload);
    if (!event) return json(200, {recorded: false});

    const accepted = event.event_type === 'unlock_grant_accepted';
    const reason = String(event.reason ?? '').slice(0, 64);
    // Rejections before signature verification carry no grant ID, so they cannot be matched.
    if (!isUuid(event.grant_id)) {
      console.warn(JSON.stringify({event: 'lock.unmatched_result', locker_id: lockerId, accepted, reason}));
      return json(200, {recorded: false});
    }
    const status = await recordLockGrantResult(
      deps.sql, tenantId.toLowerCase(), lockerId.toLowerCase(), event.grant_id.toLowerCase(), accepted, reason);
    return json(200, {recorded: status !== null});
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
