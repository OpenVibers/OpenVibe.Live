'use strict';
// Onboarding's first step names the account service and links its sign-up (12-16, Codex's UI note #1486: "Sign up at
// openvibe.tools" pointed new viewers at the tools site, while OpenVibe.Network is where accounts are made).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'onboarding.md'), 'utf8');
const step = (/## 1\. Create an Account\n\n([^\n]+)/.exec(doc) || [])[1] || '';
assert.match(step, /\[OpenVibe\.Network\]\(https:\/\/openvibe\.network\/signup\)/, step);
assert.doesNotMatch(step, /openvibe\.tools/, 'not the tools site');
console.log('onboarding-account-network: accounts are made on OpenVibe.Network');
