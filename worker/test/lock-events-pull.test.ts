/** Lock confirmation pulled from the broker by the app's status poll, against a real database. */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createLockEventPuller} from '../src/lock-events.ts';
import {connack, eventBroker, type QueuedMessage} from './fake-event-broker.ts';
import {approvedWithOtp, call, createWorld, LOCKER_ID, TENANT_ID, type World} from './helpers.ts';

const SECRET = 'lock-event-secret-0123456789-abcdefghij';
const PASSWORD = 'p4ss-w0rd-SENTINEL-9f3c';
const EVENTS_TOPIC = `locks/${TENANT_ID}/${LOCKER_ID}/events`;

let world: World;
beforeEach(async () => {
  world = await createWorld({LOCK_EVENT_SECRET: SECRET});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await world.close();
});

const accepted = (grantId: string, topic = EVENTS_TOPIC): QueuedMessage => ({
  topic, payload: JSON.stringify({event_type: 'unlock_grant_accepted', grant_id: grantId, reason: 'signature_and_claims_valid'}),
});
const rejected = (grantId: string, reason: string): QueuedMessage => ({
  topic: EVENTS_TOPIC, payload: JSON.stringify({event_type: 'unlock_grant_rejected', grant_id: grantId, reason}),
});

/** A request whose grant is published (status token_issued), plus a puller wired to a fake broker. */
async function tokenIssued(messages: (grantId: string) => QueuedMessage[], options: {minIntervalMs?: number; script?: Parameters<typeof eventBroker>[1]} = {}) {
  const flow = await approvedWithOtp(world);
  const verified = await flow.as.b('POST', `/api/v1/mobile/otp-challenges/${flow.challengeId}/verify`, {otp: flow.otp});
  expect(verified.body.request.status).toBe('token_issued');
  const grantId = world.publisher.published[0]!.grantId;
  const broker = eventBroker(messages(grantId), options.script);
  world.deps.lockEvents = createLockEventPuller({
    url: 'mqtts://broker.test:8883', username: 'worker', password: PASSWORD, connectImpl: broker.connectImpl,
    quietMs: 60, budgetMs: 1000, minIntervalMs: options.minIntervalMs ?? 0,
  });
  return {...flow, grantId, broker};
}

const poll = (flow: {as: Awaited<ReturnType<typeof approvedWithOtp>>['as']; requestId: string}) =>
  flow.as.a('GET', `/api/v1/mobile/unlock-requests/${flow.requestId}`);

describe('status poll pulls the lock result', () => {
  it('turns token_issued into actuated after one GET when the lock accepted the grant', async () => {
    const flow = await tokenIssued(grantId => [accepted(grantId)]);
    const view = await poll(flow);
    expect(view.status).toBe(200);
    expect(view.body.status).toBe('actuated');
    expect(view.body.grant_id).toBe(flow.grantId);
    expect(flow.broker.pending()).toEqual([]); // acknowledged after it was recorded
    expect(flow.broker.connectImpl).toHaveBeenCalledTimes(1);

    const entries = await world.owner`select event_type from access_lock.audit_log_entries order by seq`;
    expect(entries.map(entry => entry.event_type).at(-1)).toBe('unlock_grant.actuated');
    const [chain] = await world.owner`select access_lock.first_broken_audit_seq(${TENANT_ID}) as broken`;
    expect(chain!.broken).toBeNull();
  });

  it('shows the same result to the other participant, and does not reconnect once actuated', async () => {
    const flow = await tokenIssued(grantId => [accepted(grantId)]);
    expect((await poll(flow)).body.status).toBe('actuated');
    const asB = await flow.as.b('GET', `/api/v1/mobile/unlock-requests/${flow.requestId}`);
    expect(asB.body.status).toBe('actuated');
    expect(flow.broker.connectImpl).toHaveBeenCalledTimes(1);
  });

  it('turns token_issued into aborted after one GET when the lock rejected the grant', async () => {
    const flow = await tokenIssued(grantId => [rejected(grantId, 'presence')]);
    const view = await poll(flow);
    expect(view.body.status).toBe('aborted');
    expect(flow.broker.pending()).toEqual([]);
    const entries = await world.owner`select event_type from access_lock.audit_log_entries order by seq`;
    expect(entries.map(entry => entry.event_type).at(-1)).toBe('unlock_grant.rejected_by_lock');
  });

  it('ignores events for another grant or another locker, and still acknowledges them', async () => {
    const otherLocker = '9d1c3b7e-2a44-4f6b-8e0d-5b7c1a2f3e90';
    const flow = await tokenIssued(grantId => [
      accepted(crypto.randomUUID()), // a grant that does not exist
      accepted(grantId, `locks/${TENANT_ID}/${otherLocker}/events`), // the right grant on another locker
      accepted(grantId, `locks/${crypto.randomUUID()}/${LOCKER_ID}/events`), // another tenant
      {topic: EVENTS_TOPIC, payload: JSON.stringify({event_type: 'telemetry', grant_id: grantId})},
      {topic: EVENTS_TOPIC, payload: 'not json'},
      {topic: `locks/${TENANT_ID}/not-a-uuid/events`, payload: '{}'},
      rejected('not-a-uuid', 'signature'),
    ]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const view = await poll(flow);
    expect(view.status).toBe(200);
    expect(view.body.status).toBe('token_issued');
    expect(flow.broker.pending()).toEqual([]);
    expect((await world.owner`select actuated_at from access_lock.signed_unlock_grants where id = ${flow.grantId}`)[0]!.actuated_at).toBeNull();
  });

  it('is idempotent with the webhook path: either order, either repeated', async () => {
    const flow = await tokenIssued(grantId => [accepted(grantId)]);
    const webhook = (message: QueuedMessage) => call(world.deps, 'POST', '/api/v1/broker/lock-events', {
      token: SECRET, body: {topic: message.topic, payload: message.payload},
    });
    // The webhook helper sends the secret as a bearer token.
    const hook = await webhook(accepted(flow.grantId));
    expect(hook.status).toBe(200);
    expect(hook.body).toEqual({recorded: true});
    expect((await poll(flow)).body.status).toBe('actuated'); // not a token_issued request any more: no pull
    expect(flow.broker.connectImpl).not.toHaveBeenCalled();
    expect((await webhook(accepted(flow.grantId))).body).toEqual({recorded: true});
    expect((await world.owner`select status from access_lock.unlock_requests where id = ${flow.requestId}`)[0]!.status).toBe('actuated');
  });

  it('does not connect to the broker for requests that are not token_issued', async () => {
    const flow = await approvedWithOtp(world);
    const broker = eventBroker([]);
    world.deps.lockEvents = createLockEventPuller({
      url: 'mqtts://broker.test:8883', username: 'worker', password: PASSWORD, connectImpl: broker.connectImpl, minIntervalMs: 0,
    });
    const view = await flow.as.a('GET', `/api/v1/mobile/unlock-requests/${flow.requestId}`);
    expect(view.body.status).not.toBe('token_issued');
    expect(broker.connectImpl).not.toHaveBeenCalled();
  });

  it('leaves the response untouched when MQTT is not configured', async () => {
    const flow = await approvedWithOtp(world);
    await flow.as.b('POST', `/api/v1/mobile/otp-challenges/${flow.challengeId}/verify`, {otp: flow.otp});
    expect(world.deps.lockEvents).toBeUndefined();
    expect((await poll(flow)).body.status).toBe('token_issued');
  });

  it('never fails the GET when the pull fails, and logs only an event name and error name', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const flow = await tokenIssued(grantId => [accepted(grantId)], {script: {connack: connack(0x86)}});
    const view = await poll(flow);
    expect(view.status).toBe(200);
    expect(view.body.status).toBe('token_issued');
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('lock_events.pull_failed');
    expect(logged).toContain('broker_auth');
    expect(logged).not.toContain(PASSWORD);
    expect(logged).not.toContain(flow.grantId);
    expect(flow.broker.pending()).toHaveLength(1); // still waiting for the next poll
  });

  it('keeps the message for the next pull when recording fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const flow = await tokenIssued(grantId => [accepted(grantId)]);
    const realSql = world.deps.sql;
    // Break the database for the handler only: the first GET's own queries must still work.
    let broken = false;
    world.deps.sql = new Proxy(realSql, {
      get(target, property, receiver) {
        if (broken && property === 'begin') return () => Promise.reject(new Error('db unavailable'));
        return Reflect.get(target, property, receiver);
      },
    });
    const original = world.deps.lockEvents!;
    world.deps.lockEvents = {pull: handler => original.pull(async (topic, payload) => { broken = true; try { await handler(topic, payload); } finally { broken = false; } })};
    const first = await poll(flow);
    expect(first.status).toBe(200);
    expect(first.body.status).toBe('token_issued');
    expect(flow.broker.pending()).toHaveLength(1);

    world.deps.sql = realSql;
    world.deps.lockEvents = original;
    expect((await poll(flow)).body.status).toBe('actuated');
    expect(flow.broker.pending()).toEqual([]);
  });

  it('pulls at most once per interval and shares one pull between concurrent polls', async () => {
    const flow = await tokenIssued(() => [], {minIntervalMs: 60_000});
    const [first, second] = await Promise.all([poll(flow), flow.as.b('GET', `/api/v1/mobile/unlock-requests/${flow.requestId}`)]);
    expect([first.body.status, second.body.status]).toEqual(['token_issued', 'token_issued']);
    expect(flow.broker.connectImpl).toHaveBeenCalledTimes(1);
    await poll(flow);
    await poll(flow);
    expect(flow.broker.connectImpl).toHaveBeenCalledTimes(1); // throttled
  });
});
