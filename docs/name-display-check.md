# Visible names and intentional handles

Use `display_name || username` (or the matching camel-case fields) for a person’s visible name. Keep usernames in links, lookup keys, mentions and copyable identifiers. Mark an intentionally decorated handle with `data-ov-handle`; Shared still applies its equipment but leaves its spelling alone.

Run `ov test test/visible-names-use-display-spelling.test.js`. It uses Shared’s `name-display-audit` whole-tree check. Exact exceptions and their reasons live in `test/name-display-exceptions.json`; stale entries fail. Do not add a file-wide exemption.

This PR needs the Shared release containing `name-display-audit`, followed by this repo’s normal immutable release pin. No version or pin is advanced here. Before that release, validate against its worktree with `OV_SHARED_NAME_AUDIT_ROOT=/path/to/OpenVibe.Shared ov test test/visible-names-use-display-spelling.test.js`. CI must use the released export; the check never silently skips a missing dependency.
