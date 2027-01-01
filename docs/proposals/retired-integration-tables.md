# Retired integration tables: what is left for a contract migration

Migration `0112_drop_retired_integration` dropped the removed integration's table, its index and its columns, and the
versions of a page on that site. One column is left:

- `managed_streams.slot_powerchat_count_rs_views`. The slot settings still read and save it
  (`server/db/database.js`, `server/streaming/routes.js`), and so does the N-1 release (`test/fixtures/n-1`). First a
  release stops reading and saving it; a contract migration drops it once that release is N-1.

This folder is not served on the site (only `docs/*.md` is, at `/docs/<name>`).
