# Retired integration tables: for a contract migration

RobotStreamer support is removed from Live. What it stored stays in the schema, read by nothing, until a contract
migration drops it after the N-1 window (a release in which nothing reads the old shape, with a backup):

- `robotstreamer_integrations`, every column, with `button_presses` (0099) and `passthrough_ended_at` (0105), and its
  index `idx_rs_integrations_user_slot`. Migration `0106_robotstreamer_keys_emptied` emptied its `token` column and
  switched every row off; the rows stay until the drop.
- `managed_streams.slot_powerchat_count_rs_views`.
- `page_elsewhere_versions` rows whose `site` is `robotstreamer` (the table stays: Twitch, YouTube and Kick use it).

Until the drop, account export and deletion still cover them (`server/auth/account-data.js`).

This folder is not served on the site (only `docs/*.md` is, at `/docs/<name>`).
