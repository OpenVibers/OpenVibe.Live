'use strict';
// The engine tells the director what changed, not that a reaction would be welcome
// (plan-ai-viewers-1219: the engine "adds an ambient reaction is welcome when the scene changes",
// talk without a reason). What this proves:
//   - the scene note is a fact and never an invitation;
//   - a scene change with a real intent (a question to answer) adds no note at all;
//   - neither the engine nor the note it uses carries the old invitation again.
//   node --import ./test/helpers/pg-preload.mjs test/ai-viewers-scene-note.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { sceneNote } = require('../server/ai/viewers/notes');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'server', 'ai', 'viewers', name), 'utf8');

assert.ok(!/ambient reaction/.test(read('engine.js')), 'the engine never invites an ambient reaction');
assert.ok(!/ambient reaction/.test(read('notes.js')), 'nor does the note it uses');
assert.ok(!/ambient reaction/.test(read('director.js')) && !/ambient reaction/.test(read('scheduler.js')), 'not in the other viewers modules either');
assert.ok(/sound was just detected/.test(read('engine.js')), 'the sound note stays: it states a fact about the room');

assert.strictEqual(sceneNote(true, false), '\n\nNote: what is on screen just changed.', 'a scene change is a fact');
assert.strictEqual(sceneNote(true, true), '', 'with a real intent there is nothing to add');
assert.strictEqual(sceneNote(false, false), '', 'no scene change, no note');
assert.ok(!/welcome/.test(sceneNote(true, false)), 'the note never invites a reaction');

console.log('ai viewers scene note: all checks passed');
