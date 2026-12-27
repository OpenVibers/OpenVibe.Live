'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
// The override validates a pending Shared release without changing the consumer's immutable pin.
const { auditTree } = require(process.env.OV_SHARED_NAME_AUDIT_ROOT
    ? path.join(process.env.OV_SHARED_NAME_AUDIT_ROOT, 'name-display-audit.js')
    : 'openvibe-shared/name-display-audit');
const failures = auditTree(path.resolve(__dirname, '..'), { exceptions: require('./name-display-exceptions.json') });
assert.deepEqual(failures, [], failures.map(f => `${f.file}:${f.line}: ${f.expression} — ${f.reason}`).join('\n'));
console.log('Visible names prefer display spelling; all intentional handle exceptions still apply');
