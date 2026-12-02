-- phase: migrate
-- Stream slots with no limit (12-02, the owner: "make it so maticus can have way more than 3 stream slots he can have
-- infinite"). users.max_managed_streams -1 means no limit (database.js getManagedStreamLimit; the admin route sets it as
-- "unlimited"). An older release reads -1 as no override and keeps its own limit, so this is safe across the window.
UPDATE users SET max_managed_streams = -1 WHERE lower(username) = 'maticus';
