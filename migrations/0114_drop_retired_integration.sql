-- phase: contract
-- after: 0002
-- RobotStreamer support is removed from Live, and its last rows go: the integration table (made in 0002, with its
-- index, and the columns 0099 and 0105 added), emptied and switched off by 0106, and the versions of a page there that
-- page_elsewhere_versions kept (the table stays for Twitch, YouTube and Kick). Live's code stopped reading all of it
-- before release 1a208d5fc, the N-1 in production (test/fixtures/n-1): that release names the table only in a comment
-- and in account-data's list of column exemptions (used by its test, not by export or deletion, which read the schema),
-- and answers 410 on its page-there routes, so no version row of the site is read there. Nothing after it reads any of
-- it (test/robotstreamer-removed.test.js). Rollback: the operator-side dump taken before the deploy restores the rows.
DELETE FROM page_elsewhere_versions WHERE site = 'robotstreamer';
DROP INDEX IF EXISTS idx_rs_integrations_user_slot;
DROP TABLE IF EXISTS robotstreamer_integrations;
