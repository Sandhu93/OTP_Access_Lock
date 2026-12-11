/** Response shapes, matching the Django serializers the app and dashboard already parse. */
import type {Fragment, Tx} from './db.ts';

export interface UnlockRequestView {
  id: string;
  locker: string;
  locker_name: string;
  site_name: string;
  requester: string;
  requester_name: string;
  second_party: string | null;
  second_party_name: string | null;
  status: string;
  reason: string;
  admin_review_reason: string;
  requested_at: Date;
  expires_at: Date;
  otp_challenge_id: string | null;
  otp_delivery_status: string | null;
  grant_id: string | null;
  grant_published_at: Date | null;
}

/** Unlock requests matching `filter` (a fragment over alias r), newest first. */
export function unlockRequestViews(tx: Tx, filter: Fragment, limit = 200) {
  return tx<UnlockRequestView[]>`
    select r.id, r.locker_id as locker, l.name as locker_name, s.name as site_name,
           r.requester_id as requester, ru.display_name as requester_name,
           r.second_party_id as second_party, sp.display_name as second_party_name,
           r.status, r.reason, r.admin_review_reason, r.requested_at, r.expires_at,
           c.id as otp_challenge_id, c.delivery_status as otp_delivery_status,
           g.id as grant_id, g.published_at as grant_published_at
      from access_lock.unlock_requests r
      join access_lock.lockers l on l.id = r.locker_id
      join access_lock.sites s on s.id = l.site_id
      join access_lock.enrolled_users ru on ru.id = r.requester_id
      left join access_lock.enrolled_users sp on sp.id = r.second_party_id
      left join access_lock.otp_challenges c on c.request_id = r.id
      left join access_lock.signed_unlock_grants g
             on g.request_id = r.id and g.published_at is not null and r.status in ('token_issued', 'actuated')
     where ${filter}
     order by r.requested_at desc
     limit ${limit}`;
}

export async function unlockRequestView(tx: Tx, requestId: string): Promise<UnlockRequestView | null> {
  const [view] = await unlockRequestViews(tx, tx`r.id = ${requestId}::uuid`, 1);
  return view ?? null;
}
