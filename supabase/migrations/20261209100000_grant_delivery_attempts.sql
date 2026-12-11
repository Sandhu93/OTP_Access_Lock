-- Grant delivery attempts.
--
-- The API records each signed grant before publishing it, so a lock result for a grant whose
-- broker acknowledgement was lost can still be matched to its request. A request can therefore
-- have several attempts (a failed delivery can be retried), but at most one published grant.
--   published_at set: the broker accepted it.
--   failed_at set:    delivery failed or its outcome is unknown; a new attempt may be made.
--   neither, recent:  in flight; no second attempt is started meanwhile.

alter table access_lock.signed_unlock_grants
  drop constraint signed_unlock_grants_request_id_key;

alter table access_lock.signed_unlock_grants
  add column failed_at timestamptz,
  add column failure_reason text not null default '' check (length(failure_reason) <= 64),
  add constraint signed_unlock_grants_published_or_failed
    check (published_at is null or failed_at is null);

create unique index signed_unlock_grants_one_published_per_request
  on access_lock.signed_unlock_grants (request_id)
  where published_at is not null;

create index signed_unlock_grants_by_request
  on access_lock.signed_unlock_grants (request_id, issued_at desc);
