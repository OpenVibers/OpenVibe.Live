'use strict';
// 2026-12-23, the owner on a phone: "clicking names is broken". The feed links a person's fixed address (/u/usr_…). The
// server sends it on to /@name, but a tap inside the app never asks the server, and the app's own router answered
// "Page not found". The feed's links now go straight to the channel, and the router looks any other /u/usr_… up
// (notifications link it too), without a page load.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const js = (f) => fs.readFileSync(path.join(__dirname, '../public/js', f), 'utf8');
const app = js('app.js');
const cut = (src, from, to) => {
    const i = src.indexOf(from);
    assert.ok(i >= 0, `missing: ${from}`);
    const j = src.indexOf(to, i);
    assert.ok(j > i, `missing the end of: ${from}`);
    return src.slice(i, j + to.length);
};
const SID = 'usr_01KNMNGX6GBG65HB16YB296PBX';

(async () => {
    // ── 1. The feed: a name links to the channel, never to the fixed address ──
    const helpers = cut(app, 'function normalizeChannelUsername', '\n}\n') + cut(app, 'function channelPath', '\n}\n');
    const feed = js('content-feed.js');
    const box = vm.createContext({});
    vm.runInContext(helpers + cut(feed, 'const personHref =', ';\n') + 'this.href = personHref;', box);
    assert.strictEqual(box.href({ username: 'alex', href: `/u/${SID}` }), '/@alex');
    assert.strictEqual(box.href({ username: null, href: `/u/${SID}` }), `/u/${SID}`, 'no name known: the fixed address, which the router opens');
    assert.strictEqual(box.href({ username: 'ann', href: 'https://openvibe.media/@ann' }), 'https://openvibe.media/@ann', 'a link elsewhere stays');
    assert.ok(!/spa\(it\.(channel|by)\.href/.test(feed), 'every person link in the feed goes through personHref');

    // ── 2. The router: /u/usr_… opens the channel in the same history entry, a stranger is "not here" ──
    const route = cut(app, 'function routeFromURL()', '\n}\n');
    assert.match(route, /segments\[0\] === 'u'[\s\S]{0,400}openChannelBySubject\(segments\[1\]\)/, 'routeFromURL knows /u/usr_…');
    const open = async (answer, meanwhile = null) => {
        const calls = [];
        const location = { pathname: `/u/${SID}`, search: '?ref=x', hash: '' };
        const c = vm.createContext({
            location,
            api: async (p) => {
                calls.push(['api', p]);
                if (meanwhile) location.pathname = meanwhile;
                if (answer instanceof Error) throw answer;
                return answer;
            },
            navigate: (to, replace) => calls.push(['navigate', to, replace]),
            showNotFound: (o) => calls.push(['missing', o.title]),
        });
        vm.runInContext(helpers + cut(app, 'async function openChannelBySubject', '\n}\n') + 'this.open = openChannelBySubject;', c);
        await c.open(SID);
        return calls;
    };
    const ask = ['api', `/streams/channel/by-subject/${SID}`];
    assert.deepStrictEqual(await open({ channel: { username: 'alex' } }), [ask, ['navigate', '/@alex?ref=x', true]]);
    assert.deepStrictEqual(await open(Object.assign(new Error('Channel not found'), { status: 404 })), [ask, ['missing', 'This channel is not here']]);
    assert.deepStrictEqual(await open(new Error('Failed to fetch')), [ask, ['missing', 'Could not open this channel']], 'a failed request is not "gone"');
    assert.deepStrictEqual(await open({ channel: { username: 'alex' } }, '/chat'), [ask], 'they left while it was looked up: nothing pulls them back');
    console.log('✅ names: the feed links the channel itself; /u/usr_… opens inside the app');
})().catch((err) => { console.error(err); process.exit(1); });
