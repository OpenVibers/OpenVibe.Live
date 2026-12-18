'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const assets = require('../server/web/assets');
const { createPolicy, documentProfile } = require('../server/web/standalone-csp');
const pages = require('../server/streaming/channel-embed');

const CSP = 'Content-Security-Policy';
const REPORT = CSP + '-Report-Only';
const BASE = "default-src 'self'; frame-ancestors *";
const baselineReport = "script-src-elem 'self'; report-uri /api/csp-report";

function headers() {
    const values = { [CSP]: BASE, [REPORT]: baselineReport };
    return { values, getHeader: (name) => values[name], setHeader: (name, value) => { values[name] = value; } };
}

for (const name of ['embed', 'popout', 'media', 'capture']) {
    const normal = headers();
    createPolicy('')(normal, name);
    assert.equal(normal.values[CSP], BASE);
    const [existing, report] = normal.values[REPORT];
    assert.equal(existing, baselineReport);
    assert.match(report, /script-src 'self' .*script-src-attr 'none'; worker-src 'self' blob:; report-uri \/api\/csp-report/);
    assert.doesNotMatch(report, /unsafe-inline|(?<!wasm-)unsafe-eval|frame-ancestors|connect-src|media-src/);
    const enrolled = headers();
    createPolicy('unknown, ' + name)(enrolled, name);
    assert.deepEqual(enrolled.values[CSP], [BASE, report]);
    assert.equal(enrolled.values[REPORT], baselineReport);
    const other = headers();
    createPolicy('*,' + (name === 'capture' ? 'embed' : 'capture'))(other, name);
    assert.equal(other.values[CSP], BASE, 'only the enabled surface moves to enforce');
    if (name === 'embed' || name === 'popout') assert.match(report, /'wasm-unsafe-eval' https:\/\/cdn\.jsdelivr\.net/);
}

for (const name of ['index.html', 'popout-chat.html', 'obs/scene.html', 'kiosk.html', '../whip-publisher.html']) {
    const res = headers();
    createPolicy('embed,popout,media,capture,*,1')(res, documentProfile(name));
    assert.deepEqual(res.values, { [CSP]: BASE, [REPORT]: baselineReport });
}
assert.equal(documentProfile('media-player.html'), 'media');
assert.equal(documentProfile('whip-publisher.html'), 'capture');

const activeInlineScripts = (html) => [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter((match) => !/\bsrc\s*=/.test(match[1]) && !/type="application\/json"/.test(match[1])).map((m) => m[2]);
for (const body of [pages.html(), pages.popoutHtml({ username: 'fixture' }), assets.document('media-player.html').html]) {
    assert.deepEqual(activeInlineScripts(body), []);
    assert.doesNotMatch(body, /\son[a-z]+\s*=/i);
}
const capture = activeInlineScripts(assets.document('whip-publisher.html').html);
assert.equal(capture.length, 1, 'the hosted WHIP demo stays a single downloadable HTML file');
const ownScript = crypto.createHash('sha256').update(capture[0].replace(/\r\n?/g, '\n')).digest('base64');
const res = headers();
createPolicy('capture')(res, 'capture');
assert.ok(res.values[CSP][1].includes("'sha256-" + ownScript + "'"), 'update the pinned WHIP hash only after checking the one emitted script');

const controller = fs.readFileSync(path.join(__dirname, '../public/js/media-player.js'), 'utf8');
assert.doesNotMatch(controller, /\son(?:click|change|input)=/i);
assert.match(controller, /addEventListener\('click', queueAction\)/);
console.log('standalone CSP: report/enforce isolation, compatibility and emitted script checks passed');
