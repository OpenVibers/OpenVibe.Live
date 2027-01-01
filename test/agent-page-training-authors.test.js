'use strict';
// Public metadata wiring only. No application boot, account, event, service or AI operation.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { authorsMayTrain } = require('openvibe-shared/agent-layer');
const fixture = path.join(__dirname, '../server/agent-pages.js');
const AUTHOR = 'usr_00000000000000000000000001';

function load({ signals = true, subject = AUTHOR } = {}) {
    const html = '<html><head><title>Public example</title></head><body><main>Example</main></body></html>';
    const reader = { filter() { throw Error('no external reads in the metadata fixture'); } };
    let options;
    const pages = {
        SEO_ROUTE_RE: /^\//,
        _pageParam: () => 1,
        _pageMeta: async p => ({ title: 'Public example', ...(p === '/@example' || p === '/recap/1' ? { trainSubject: subject } : {}) }),
        _train: m => signals && Object.hasOwn(m, 'trainSubject') ? false : undefined,
        render: () => html,
    };
    const stubs = {
        './seo/pages': pages,
        './web/robots-header': {},
        './auth/ai-training': { readerForAgentLayer: () => reader },
        './agent-descriptor': {},
        'openvibe-shared/agent-layer': { mount: (_app, o) => { options = o; } },
    };
    const m = { exports: {} };
    vm.runInThisContext(`(function(require,module,exports){${fs.readFileSync(fixture, 'utf8')}\n})`, { filename: fixture })(name => {
        assert.ok(Object.hasOwn(stubs, name), `unexpected dependency ${name}`);
        return stubs[name];
    }, m, m.exports);
    m.exports.mount({ get: () => () => ({}), use: () => {} });
    return { reader, options };
}
(async () => {
    const on = load();
    assert.equal(on.options.aiTraining, on.reader, 'mount reuses the shared existing reader');
    for (const p of ['/profile', '/content']) assert.ok(!Object.hasOwn(await on.options.render(p), 'authors'), 'unowned page is unchanged');
    for (const p of ['/@example', '/recap/1']) {
        assert.deepEqual((await on.options.render(p)).authors, [AUTHOR], 'owned public page names its author');
    }
    const page = await on.options.render('/@example');
    const unknown = await load({ subject: null }).options.render('/@example');
    assert.deepEqual(unknown.authors, [null], 'unknown author remains unknown, not an empty author list');
    // The installed helper's pure metadata decision, with only invented sets of accepted labels.
    assert.equal(await authorsMayTrain({ filter: async () => [AUTHOR] }, page.authors), true);
    assert.equal(await authorsMayTrain({ filter: async () => [] }, page.authors), false);
    assert.equal(await authorsMayTrain(null, unknown.authors), false);
    const off = load({ signals: false });
    assert.equal(off.options.aiTraining, off.reader, 'the mount survives a later switch change');
    assert.ok(!Object.hasOwn(await off.options.render('/@example'), 'authors'), 'no new signal while the switch is off');
    assert.equal(await on.options.render('/p/example'), null, 'the handed-over paste is not given a second Live twin');
    console.log('agent-page-training-authors: owned metadata, absent, off and existing handover pass');
})().catch(e => { console.error(e); process.exitCode = 1; });
