'use strict';
// AI Moments keeps going (12-15, the owner on the desktop home: "doesnt fill up or allow for load more": the row stopped
// at the AI's four picks with half of it empty). After the picks come the Moments feed's pages (/api/content/moments),
// one at a time as the reader nears the row's end, never a moment twice; when the feed is done, a card to /moments.
//   node test/home-moments-more.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-home.js'), 'utf8');
function fn(name) {
    const at = src.search(new RegExp(`(?:async )?function ${name}\\(`));
    assert.ok(at >= 0, `${name} is in app-home.js`);
    let depth = 0;
    for (let i = src.indexOf('{', src.indexOf(')', at)); i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
}
const page = /const HOME_MOMENTS_PAGE = (\d+);/.exec(src);
assert.ok(page, 'the page size is named');

function setup(pages) {
    const { window, document } = parseHTML('<!doctype html><html><body><div id="home-moments-section" style="display:none"><div class="moments-row" id="row"></div></div></body></html>');
    const observed = [];
    class IO {
        constructor(cb, opts) { this.cb = cb; this.opts = opts; observed.push(this); }
        observe(el) { this.el = el; }
        disconnect() { this.off = true; }
        fire() { this.cb([{ isIntersecting: true, target: this.el }]); }
    }
    const asked = [];
    const ctx = {
        window, document, IntersectionObserver: IO, Promise, Set, Object, String, encodeURIComponent,
        handleLinkClick: () => false,
        fetch: async (url) => {
            asked.push(url);
            const p = pages.shift();
            if (!p) return { ok: false, status: 500 };
            return { ok: true, json: async () => p };
        },
    };
    vm.createContext(ctx);
    vm.runInContext(`const HOME_MOMENTS_PAGE = ${page[1]};
const _homeMoments = { next: null, done: false, loading: false, seen: new Set(), io: null, row: null };
${fn('_homeMomentKeys')}\n${fn('homeMomentCard')}\n${fn('homeMomentWho')}\n${fn('_homeMomentPickCards')}\n${fn('homeMomentsPicks')}\n${fn('_homeMomentFromFeed')}\n${fn('homeMomentsStart')}\n${fn('homeMomentsTail')}\n${fn('homeMomentsMore')}
this.api = { homeMomentCard, homeMomentsPicks, homeMomentsStart, homeMomentsMore, state: _homeMoments };`, ctx);
    return { ctx, document, observed, asked, row: document.getElementById('row') };
}
const settle = () => new Promise((r) => setImmediate(r));

(async () => {
    const picks = [
        { title: 'Cat Interrupts With Perfect Timing', thumbnail: 'https://openvibe.community/p/cat/screenshot', href: 'https://openvibe.video/v/7000?t=268', username: 'alex' },
        { title: 'Garlic and Spices Party', thumbnail: 'https://openvibe.community/p/garlic/screenshot', href: 'https://openvibe.video/v/7003?t=1365', username: 'alex' },
    ];
    const feed1 = {
        next: 'CURSOR-2',
        items: [
            // The same moment as a pick (its recording and second): not twice.
            { kind: 'paste', title: 'Garlic and Spices Party', image_url: 'https://openvibe.community/p/garlic/screenshot', href: '/p/x', moment_href: '/vod/7003?t=1365', channel: { username: 'alex', display_name: 'Alex' } },
            { kind: 'paste', title: 'Tessy Gestures Mid-Stream', image_url: 'https://openvibe.community/p/tessy/screenshot', href: '/p/y', moment_href: '/vod/7004?t=3844', channel: { username: 'moosely' } },
            { kind: 'recap', title: 'Alex’s Chill Cat Stream', thumbnail_url: 'https://openvibe.media/t/vod-7008-1.jpg', href: '/recap/3358', channel: { username: 'alex', display_name: 'Alex' } },
            { kind: 'paste', title: 'No picture', href: '/p/z' },
            { kind: 'paste', title: 'Not https', image_url: 'http://example.com/a.jpg', href: '/p/w' },
        ],
    };
    const feed2 = { next: null, items: [{ kind: 'clip', title: 'A clip', thumbnail_url: 'https://openvibe.media/t/clip-1.jpg?w=320', href: '/clip/9' }] };
    const { ctx, document, observed, asked, row } = setup([feed1, feed2]);
    const { api } = ctx;
    row.replaceChildren(...picks.map((m) => api.homeMomentCard({ title: m.title, image: m.thumbnail, href: m.href, who: m.username })));
    api.homeMomentsStart(row, picks);
    const titles = () => [...row.querySelectorAll('.moment-card:not(.home-rail-tail) .moment-title')].map((t) => t.textContent);

    // The picks, then one placeholder, watched against the row itself.
    assert.deepStrictEqual(titles(), picks.map((m) => m.title));
    assert.strictEqual(row.lastElementChild.className, 'moment-card home-rail-tail moment-skel', 'a placeholder ends the row');
    assert.strictEqual(row.lastElementChild.getAttribute('aria-hidden'), 'true');
    const io = observed[observed.length - 1];
    assert.strictEqual(io.opts.root, row, 'watched against the row, not the page');
    assert.match(io.opts.rootMargin, /^0px \d+% 0px 0px$/);

    // Near the end: the first page of the feed, without the pick it already shows or anything without a picture.
    const waiting = row.lastElementChild;
    assert.ok(!waiting.classList.contains('is-loading'), 'a waiting placeholder stands still');
    io.fire(); io.fire();
    assert.ok(waiting.classList.contains('is-loading'), 'it pulses once its page is asked for');
    await settle();
    assert.ok(!row.lastElementChild.classList.contains('is-loading'), 'the next one waits again');
    assert.deepStrictEqual(asked, [`/api/content/moments?limit=${page[1]}`], 'one page at a time');
    assert.deepStrictEqual(titles(), [picks[0].title, picks[1].title, 'Tessy Gestures Mid-Stream', 'Alex’s Chill Cat Stream'], 'no moment twice, none without a picture');
    const recap = [...row.querySelectorAll('.moment-card')].find((a) => /Chill Cat/.test(a.textContent));
    assert.strictEqual(recap.querySelector('img').getAttribute('src'), 'https://openvibe.media/t/vod-7008-1.jpg?w=480&fmt=webp', 'Media pictures at the card\'s size');
    assert.strictEqual(recap.querySelector('.moment-kind').textContent, 'Recap', 'a recap says so');
    assert.strictEqual(recap.getAttribute('href'), '/recap/3358');
    const tessy = [...row.querySelectorAll('.moment-card')].find((a) => /Tessy/.test(a.textContent));
    assert.strictEqual(tessy.getAttribute('href'), '/vod/7004?t=3844', 'a moment opens at its second');
    assert.strictEqual(tessy.querySelector('.moment-user').textContent, 'moosely');
    assert.ok(!tessy.querySelector('.moment-kind'), 'a moment needs no label');
    assert.strictEqual(document.getElementById('home-moments-section').style.display, '', 'the section shows');
    assert.strictEqual(row.querySelectorAll('.home-rail-tail').length, 1, 'one tail, never two');

    // The next page by its cursor; the feed is done: one card to every moment.
    observed[observed.length - 1].fire();
    await settle();
    assert.strictEqual(asked[1], `/api/content/moments?limit=${page[1]}&cursor=CURSOR-2`, 'the next page by the feed\'s cursor');
    assert.strictEqual(titles()[titles().length - 1], 'A clip');
    const clip = [...row.querySelectorAll('.moment-card')].find((a) => /A clip/.test(a.textContent));
    assert.strictEqual(clip.querySelector('img').getAttribute('src'), 'https://openvibe.media/t/clip-1.jpg?w=320', 'a picture that already has its size keeps it');
    assert.strictEqual(clip.querySelector('.moment-kind').textContent, 'Clip');
    const end = row.lastElementChild;
    assert.ok(end.classList.contains('moment-end') && end.getAttribute('href') === '/moments' && /Every moment/.test(end.textContent), 'the row ends with the way to /moments');
    assert.strictEqual(row.querySelectorAll('.moment-skel').length, 0);

    // A feed that does not answer: the end card at once, no retry loop.
    {
        const s = setup([]);
        s.row.replaceChildren(s.ctx.api.homeMomentCard({ title: 'One', image: 'https://openvibe.community/p/1/screenshot', href: '/vod/1?t=1' }));
        s.ctx.api.homeMomentsStart(s.row, [{ title: 'One', href: '/vod/1?t=1' }]);
        s.observed[s.observed.length - 1].fire();
        await settle();
        assert.strictEqual(s.asked.length, 1);
        assert.ok(s.row.lastElementChild.classList.contains('moment-end'), 'the end card still leads to /moments');
    }

    // The pulse draws twice (kept copy, then fresh) and again on a warm visit: the same picks keep the row, the cards it
    // loaded since and the focus, but each pick's credit follows the fresh answer (12-21 review: it kept the old line).
    {
        const s = setup([{ next: 'C2', items: [{ kind: 'paste', title: 'Feed one', image_url: 'https://openvibe.community/p/f1/screenshot', href: '/p/f1', moment_href: '/vod/9001?t=5' }] }]);
        const pick = (who) => [{ title: 'Pick', thumbnail: 'https://openvibe.community/p/pk/screenshot', href: '/vod/9000?t=1', ...who }];
        const credit = () => { const u = s.row.firstElementChild.querySelector('.moment-user'); return u ? u.textContent : null; };
        s.ctx.api.homeMomentsPicks(s.row, pick({ username: null, display_name: null }));
        assert.strictEqual(credit(), null, 'no owner known, no name');
        s.observed[s.observed.length - 1].fire();
        await settle();
        const first = s.row.firstElementChild;
        const fed = [...s.row.querySelectorAll('.moment-card')].find((a) => /Feed one/.test(a.textContent));
        assert.ok(fed, 'a feed card was appended');
        const askedBefore = s.asked.length;
        s.ctx.api.homeMomentsPicks(s.row, pick({ username: 'alex', display_name: 'Alex' }));
        assert.strictEqual(credit(), 'Alex', 'missing → known: the name appears');
        s.ctx.api.homeMomentsPicks(s.row, pick({ username: 'alex', display_name: 'Alexander' }));
        assert.strictEqual(credit(), 'Alexander', 'a rename follows');
        s.ctx.api.homeMomentsPicks(s.row, pick({ username: null, display_name: null }));
        assert.strictEqual(credit(), null, 'known → missing: the old name goes');
        assert.strictEqual(s.row.firstElementChild, first, 'the pick card is the same node (focus stays)');
        assert.ok(fed.parentNode === s.row, 'the appended feed card stays');
        assert.strictEqual(s.asked.length, askedBefore, 'no feed restart');
        // New picks still redraw.
        s.ctx.api.homeMomentsPicks(s.row, [{ title: 'Other', thumbnail: 'https://openvibe.community/p/o/screenshot', href: '/vod/9002?t=1', username: 'b', display_name: 'B' }]);
        assert.notStrictEqual(s.row.firstElementChild, first, 'other picks redraw the row');
        assert.strictEqual(s.row.firstElementChild.querySelector('.moment-user').textContent, 'B');
    }
    // A repeated response still needs a fresh check before its cached pick can paint: the kept copy draws no pick (no
    // picture, no name), the fresh answer draws it with its credit.
    {
        const pulse = { moments: [{ href: '/vod/1', thumbnail: 'https://img.example/pick', display_name: 'Now Public', username: 'creator' }] };
        const painted = [];
        const ctx = {
            apiSWR: async (_path, render, { onFresh }) => { render(pulse, true); onFresh(pulse); },
            _renderHomePulse: (p) => painted.push([...p.moments].filter((m) => m.thumbnail).map((m) => [m.username, m.display_name])),
            document: { getElementById: () => null }, homeMomentsWithhold: () => {},
        };
        await vm.runInNewContext('let _homePulseRequest = 0;\n' + fn('_homeLater') + fn('loadHomePulse') + '\nloadHomePulse()', ctx);
        assert.deepStrictEqual(painted, [[], [['creator', 'Now Public']]]);
    }
    // 12-21 review: an older pulse reply landing after a newer no-credit one must not put the name back, and a failed
    // request after the kept copy expired must not leave the last visit's credit up. The pick cards and the feed cards
    // after them stay the same nodes (focus stays); only the picks' credit waits for the latest public proof.
    {
        const s = setup([{ next: null, items: [{ kind: 'paste', title: 'Feed one', image_url: 'https://openvibe.community/p/f1/screenshot', href: '/p/f1', moment_href: '/vod/9001?t=5', channel: { username: 'tessy', display_name: 'Tessy' } }] }]);
        s.row.id = 'home-moments-row';
        const pick = (who) => ({ moments: [{ title: 'Pick', thumbnail: 'https://openvibe.community/p/pk/screenshot', href: '/vod/9000?t=1', ...who }] });
        const credit = () => { const u = s.row.firstElementChild.querySelector('.moment-user'); return u ? u.textContent : null; };
        const pending = [];
        Object.assign(s.ctx, {
            apiSWR: (_path, _render, { onFresh }) => new Promise((resolve, reject) => {
                pending.push({ answer: (p) => { onFresh(p); resolve(p); }, fail: () => reject(new Error('offline')) });
            }),
            _renderHomePulse: (p) => s.ctx.api.homeMomentsPicks(s.row, p.moments),
        });
        vm.runInContext(`let _homePulseRequest = 0;\n${fn('homeMomentsWithhold')}\n${fn('_homeLater')}\n${fn('loadHomePulse')}\nthis.loadHomePulse = loadHomePulse;`, s.ctx);
        const first = s.ctx.loadHomePulse();
        pending[0].answer(pick({ username: 'alex', display_name: 'Alex' }));
        await first;
        assert.strictEqual(credit(), 'Alex');
        s.observed[s.observed.length - 1].fire();
        await settle();
        const card = s.row.firstElementChild;
        const fed = [...s.row.querySelectorAll('.moment-card')].find((a) => /Feed one/.test(a.textContent));
        assert.ok(fed && fed.querySelector('.moment-user'), 'a credited feed card was appended');

        const older = s.ctx.loadHomePulse();
        assert.strictEqual(credit(), null, 'while a request is out, the old credit is withheld');
        const newer = s.ctx.loadHomePulse();
        pending[2].answer(pick({ username: null, display_name: null }));
        await newer;
        pending[1].answer(pick({ username: 'alex', display_name: 'Alex' }));
        await older;
        assert.strictEqual(credit(), null, 'an older reply never restores a name the newer one withheld');

        const ok = s.ctx.loadHomePulse();
        pending[3].answer(pick({ username: 'alex', display_name: 'Alex' }));
        await ok;
        assert.strictEqual(credit(), 'Alex', 'the latest proof names the owner again');
        const failed = s.ctx.loadHomePulse();
        pending[4].fail();
        await failed;
        assert.strictEqual(credit(), null, 'a failed request (no kept copy) leaves no old credit visible');
        assert.strictEqual(s.row.firstElementChild, card, 'the pick card is the same node throughout (focus stays)');
        assert.ok(fed.parentNode === s.row && fed.querySelector('.moment-user').textContent === 'Tessy', 'feed cards and their own credit stay');
    }
    // Exercise the real storage write as well as the mounted rail across an offline revisit.
    {
        const s = setup([{ next: null, items: [{ kind: 'paste', title: 'Appended', image_url: 'https://img.example/feed', href: '/p/feed' }] }]);
        s.row.id = 'home-moments-row';
        const pending = [];
        const storage = new Map();
        const pulse = (id) => ({ moments: [{ title: id, href: '/vod/' + id, thumbnail: 'https://img.example/pick' }] });
        const render = s.ctx.api.homeMomentsPicks;
        Object.assign(s.ctx, {
            api: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
            _renderHomePulse: (p) => render(s.row, p.moments),
            localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
        });
        const swr = ['_swrKey', '_swrTrim', 'apiSWR', 'homeMomentsWithhold', '_homeLater', 'loadHomePulse'].map(fn).join('\n');
        vm.runInContext(`let _homePulseRequest = 0; const _SWR_SCHEMA = 2, _SWR_PREFIX = 'test:';\n${swr}`, s.ctx);
        const older = s.ctx.loadHomePulse();
        const newer = s.ctx.loadHomePulse();
        pending[1].resolve(pulse('2'));
        await newer;
        s.observed.at(-1).fire();
        await settle();
        const nodes = [...s.row.children];
        assert.ok(nodes.some(node => node.textContent.includes('Appended')));
        pending[0].resolve(pulse('1'));
        await older;
        const [key, value] = [...storage][0];
        assert.equal(JSON.parse(value).d.moments[0].href, '/vod/2', 'an older response cannot overwrite storage');
        storage.set(key, JSON.stringify({ ...JSON.parse(value), d: pulse('1') }));
        const offline = s.ctx.loadHomePulse();
        pending[2].reject(new Error('offline'));
        await offline;
        assert.ok(nodes.length === s.row.children.length && nodes.every((node, i) => s.row.children[i] === node),
            'cached picks cannot replace mounted cards, including the focused node and appended feed');
    }
    // And a card is built from nodes, never from a markup string with the feed's words in it.
    assert.ok(!/innerHTML[^;\n]*\$\{[^}]*(title|image|href)/.test(fn('homeMomentCard')), 'no feed text through innerHTML');
    console.log('home moments: the picks, then the feed a page at a time, never twice, then "Every moment"');
})().catch((e) => { console.error(e); process.exit(1); });
