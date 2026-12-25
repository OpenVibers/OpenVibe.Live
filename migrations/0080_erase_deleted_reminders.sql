-- phase: migrate
-- Schedule reminders name the follower by Network subject only (migration 0034), so the account deletion of releases
-- before this one never saw them: a person Live had already erased could still be on a schedule's reminder list.
-- server/auth/account-data.js now exports and erases them by subject. This removes the ones left behind, under the
-- subject of every deletion Live has applied (account_data_events). Rows of anyone else stay. Idempotent.
DELETE FROM agent_schedule_reminders r
 USING account_data_events e
 WHERE e.kind = 'deletion' AND r.subject_id = e.subject;
