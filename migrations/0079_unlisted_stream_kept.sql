-- phase: expand
-- An unlisted slot's sessions stay unlisted when the slot is deleted (migration 0078 keeps the switch on the slot only,
-- and deleting a slot unlinks its sessions: they read as listed and came back onto the lists, Search and Chat's
-- context). db.deleteManagedStream copies the slot's switch here before it unlinks them; db.listedSql,
-- db.isStreamUnlisted and the other readers of the switch read either (server/db/database.js).
ALTER TABLE streams ADD COLUMN IF NOT EXISTS kept_unlisted boolean NOT NULL DEFAULT false;
