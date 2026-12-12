/**
 * An AI answer stored as its JSON reads as prose (12-12, the owner's About tab: "AI summary from past streams" showed
 * {"line":"Kitchen cooking, dish duty, a napping cat and friends hanging out on camera.","overview":"Alex streams IRL
 * from home, … In the living room, fri.). Whole or cut off mid string, the overview's prose is taken (its last full
 * sentence when cut), the line too; the write path, the stored-row cleanup and the About tab's read all use it.
 *
 *   node test/ai-overview-json.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.NODE_ENV = 'test';
const db = require('../server/db/database');
const un = db.aiTextFromJson;

// The owner's row: cut off mid string.
const cut = '{"line":"Kitchen cooking, dish duty, a napping cat and friends hanging out on camera.","overview":"Alex streams IRL from home, mostly cooking at the stove, washing dishes and wiping down a cluttered kitchen counter, with the occasional session on a big red glass water pipe. In the living room, fri';
const a = un(cut);
assert.strictEqual(a.text, 'Alex streams IRL from home, mostly cooking at the stove, washing dishes and wiping down a cluttered kitchen counter, with the occasional session on a big red glass water pipe.', 'its last full sentence');
assert.strictEqual(a.line, 'Kitchen cooking, dish duty, a napping cat and friends hanging out on camera.');

// Whole JSON.
const whole = un('{"line":"Short.","overview":"Streams games. Talks with chat \\"a lot\\"."}');
assert.strictEqual(whole.text, 'Streams games. Talks with chat "a lot".');
assert.strictEqual(whole.line, 'Short.');

// The older shape, description.
assert.strictEqual(un('{"description":"Builds robots live."}').text, 'Builds robots live.');

// Prose stays prose, untouched.
assert.strictEqual(un('Alex streams IRL from home.').text, 'Alex streams IRL from home.');
assert.strictEqual(un('{not json at all').text, '{not json at all', 'braces with no known field stay');

// Where it is used.
const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'db', 'database.js'), 'utf8');
assert.match(src, /const unwrapped = _aiTextFromJson\(overview \|\| ''\);\n\s+overview = unwrapped\.text;/, 'the write path');
assert.match(src, /FROM streamer_overviews WHERE overview LIKE '\{%' OR overview LIKE '\[%'/, 'the stored rows');
const routes = fs.readFileSync(path.join(__dirname, '..', 'server', 'streaming', 'routes.js'), 'utf8');
assert.match(routes, /publicChannel\.ai_overview = _ovText \? \(db\.aiTextFromJson\(_ovText\)\.text \|\| null\) : null;/, 'the About tab');
assert.match(fs.readFileSync(path.join(__dirname, '..', 'server', 'ai', 'ai-analysis.js'), 'utf8'), /db\.aiTextFromJson\(o && o\.overview\)/, 'the generator');
console.log('AI overview stored as JSON reads as prose: whole, cut off, older shapes; prose untouched');
process.exit(0);
