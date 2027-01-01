'use strict';
// The camera's close notice uses the main broadcast's terminal close decisions.
// Exercise only the callback with inert state and a counting double: no socket or media.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../public/js/broadcast-cam-pip.js'), 'utf8');
const handler = source.match(/^\s*ws\.addEventListener\('close', (.*)\);$/m);
assert.ok(handler, 'camera close callback exists');
function retries(code, closing = false) {
    let count = 0;
    const sess = { closing };
    const notice = new Function('sess', 'retry', 'return ' + handler[1])(sess, () => { count++; });
    notice({ code });
    return count;
}
for (const code of [4010, 4011]) assert.equal(retries(code), 0, 'a terminal refusal must not retry');
for (const code of [4009, 4012, 1006]) assert.equal(retries(code), 1, 'other close notices keep the existing behavior');
assert.equal(retries(1006, true), 0, 'a closing session must not retry');
console.log('camera close notice: 6 inert decisions');
