# Visible names and intentional handles

Use `display_name || username` (or the matching camel-case fields) for a person’s visible name. Keep usernames in links, lookup keys, mentions and copyable identifiers. Mark an intentionally decorated handle with `data-ov-handle`; Shared still applies its equipment but leaves its spelling alone.

The whole-tree check is Shared’s `name-display-audit` (OpenVibe.Shared#1230). No released Shared has it yet, so its test is not in this repository: `test/run.js` runs every `*.test.js`, and a test that loads a missing export fails CI. It comes with the pin to the first Shared release that has `name-display-audit`, as `test/visible-names-use-display-spelling.test.js`:

```js
const { auditTree } = require('openvibe-shared/name-display-audit');
const failures = auditTree(path.resolve(__dirname, '..'), { exceptions: require('./name-display-exceptions.json') });
assert.deepEqual(failures, [], failures.map(f => `${f.file}:${f.line}: ${f.expression} — ${f.reason}`).join('\n'));
```

The exact exceptions and their reasons are already in `test/name-display-exceptions.json`. Once the check runs, a stale entry fails it. Do not add a file-wide exemption. The check never skips silently when the export is missing.
