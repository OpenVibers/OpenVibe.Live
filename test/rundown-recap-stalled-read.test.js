'use strict';
/**
 * OPS-06: The Rundown's topic, episode and streamer pages and the after-show report answer while their one read hangs.
 *
 * Each of /rundown/t/<slug>, /rundown/e/<id>, /rundown/<name> and /recap/<id> waited with no limit on one read of Live's
 * database (read.topic, read.episode, read.streamer, recap.getRecap), so a stalled pool held the page and its Markdown
 * twin for as long as it hung. A read that threw was "not found". Here the reads hang, then fail, then answer late. Each
 * page must come back fast as a 503 with its navigation, heading and links, kept nowhere. Its twin must be a 503 too. A
 * read is never handed to a request that came after it started (main's page cache rule, #1748: a later render reads
 * what is there now), but once it has hung past its limit no second read is started for that page while it hangs, and
 * a late answer must not be kept as the next request's answer. A read that answers "nothing" is still not found.
 *
 *   node test/rundown-recap-stalled-read.test.js
 */
const assert = require('node:assert/strict');
const crawl = require('./security-crawl');

const hang = () => new Promise(() => {});

async function run() {
    const temp = crawl.tempEnv('rundown-recap-stalled-read');
    try {
        const server = await crawl.boot(temp, crawl.networkKeys(temp).env);
        const read = require('../server/rundown/read');
        const recap = require('../server/recap/recap');
        const pages = require('../server/seo/pages');
        const calls = { topic: 0, episode: 0, streamer: 0, recap: 0 };
        let mode = 'hang';
        const stub = (name, found) => async (...args) => {
            calls[name] += 1;
            if (mode === 'hang') {
                // A hide or opt-out that lands while this read hangs (server/seo/pages.js invalidateRundown).
                if (args[0] === 'withdrawn') pages.invalidateRundown();
                return hang();
            }
            if (mode === 'fail') throw new Error('connection terminated');
            if (mode === 'none') return null;
            return found(...args);
        };
        read.topic = stub('topic', (slug) => ({ topic: { slug, title: 'Fridges', summary: 'Streamers on fridges.', streamers: 2 }, takes: [], related: [] }));
        read.episode = stub('episode', (id) => ({ episode: { title: 'Night of fridges', logline: 'A long talk about fridges.' }, stream: { id: Number(id), user: { username: 'goosely', display_name: 'Goosely' } }, segments: [], more: [] }));
        read.streamer = stub('streamer', (name) => ({ user: { username: name, display_name: 'Goosely' }, opted_out: false, topics: [{ title: 'Fridges' }] }));
        recap.getRecap = stub('recap', (id) => ({ ai: false, streamer: { username: 'goosely', display_name: 'Goosely' }, stream: { id, title: 'Fridge stream', duration_seconds: 3600, ended_at: '2026-12-20 10:00:00' }, write: { headline: 'A cold night', summary: 'Fridges, all night.', grade: 'A' }, vod: null }));
        // The readers take the report with what it was read from (recap.storedRecap) and serve it only while it is still stored
        // so after their waits (recap.unchangedSince): this stand-in is never rewritten.
        recap.storedRecap = async (id) => { const report = await recap.getRecap(id); return report ? { id: Number(id), json: 'stand-in', report } : null; };
        recap.unchangedSince = async () => true;
        // Main's rule (#1866): the report's head names it only when a stranger may read it (recap.shownToEveryone).
        let shown = 'yes';
        let shownCalls = 0;
        recap.shownToEveryone = async () => { shownCalls += 1; return shown === 'hang' ? hang() : shown === 'yes'; };

        const routes = [
            ['/rundown/t/fridges', 'topic', 'this topic', 'The Rundown'],
            ['/rundown/e/4242', 'episode', 'this episode', 'The Rundown'],
            ['/rundown/goosely', 'streamer', "this streamer&#39;s page|this streamer's page", 'The Rundown'],
            ['/recap/4242', 'recap', 'this report', 'After-show report'],
        ];
        const unavailable = async (path, what, heading, label) => {
            const started = Date.now();
            const r = await server.request('GET', path, { timeoutMs: 6000 });
            const took = Date.now() - started;
            assert.ok(!r.timedOut, `${label}: ${path} answered`);
            assert.ok(took < 3500, `${label}: ${path} waited ${took} ms on its read`);
            assert.equal(r.status, 503, `${label}: ${path} is "come back soon", not a page to index or a 404`);
            assert.equal(r.headers['retry-after'], '30', `${label}: ${path} Retry-After`);
            assert.equal(r.headers['cache-control'], 'no-store', `${label}: ${path} is kept nowhere`);
            const snapshot = /<div id="seo-prerender"[^>]*>([\s\S]*?)<\/main><\/div>/.exec(r.text);
            assert.ok(snapshot, `${label}: ${path} has its no-JS body`);
            assert.match(snapshot[1], /<nav aria-label="OpenVibe\.Live"><a href="\/">OpenVibe\.Live<\/a>[\s\S]*<a href="\/documentation">/, `${label}: ${path} navigation`);
            assert.match(snapshot[1], new RegExp(`<main><h[12]>${heading}</h[12]>`), `${label}: ${path} heading`);
            assert.match(snapshot[1], new RegExp(`We could not load (?:${what}) just now\\. <a href="[^"]*${path}">Try again</a>`), `${label}: ${path} says what happened and links back`);
            assert.match(snapshot[1], path.startsWith('/recap') ? /href="[^"]*\/moments"/ : /href="[^"]*\/docs\/rundown"/, `${label}: ${path} links onward`);
            assert.match(r.text, /<meta name="robots" content="noindex,follow">/, `${label}: ${path} is not indexed`);
            assert.match(r.text, new RegExp(`<link rel="canonical" href="[^"]*${path}">`), `${label}: ${path} canonical`);
            for (const twin of [`${path}.md`, `${path}?format=markdown`]) {
                const t = await server.request('GET', twin, { timeoutMs: 6000 });
                assert.ok(!t.timedOut, `${label}: ${twin} answered`);
                assert.equal(t.status, 503, `${label}: ${twin} is a 503, not a twin kept 300 s or "Not found"`);
                assert.equal(t.headers['cache-control'], 'no-store', `${label}: ${twin} is kept nowhere`);
                assert.equal(t.headers['retry-after'], '30', `${label}: ${twin} Retry-After`);
                assert.match(t.text, /^# Try again in a moment\n\nThis page could not be loaded just now\./, `${label}: ${twin} says so, in the words of a channel twin`);
            }
            // A HEAD is never rendered by the SEO middleware: the agent layer renders it, and it must carry the headers its GET
            // has (the HTML page, noindex), not the Markdown twin's.
            const head = await server.request('HEAD', path, { headers: { accept: 'text/html' }, timeoutMs: 6000 });
            assert.ok(!head.timedOut, `${label}: HEAD ${path} answered`);
            assert.equal(head.status, 503, `${label}: HEAD ${path} is a 503`);
            assert.match(head.headers['content-type'] || '', /^text\/html/, `${label}: HEAD ${path} is the HTML page, as its GET`);
            assert.equal(head.headers['x-robots-tag'], r.headers['x-robots-tag'], `${label}: HEAD ${path} carries its GET's X-Robots-Tag`);
            assert.equal(head.headers['x-robots-tag'], 'noindex,follow', `${label}: HEAD ${path} is not indexed`);
            assert.equal(head.headers['cache-control'], 'no-store', `${label}: HEAD ${path} is kept nowhere`);
            assert.equal(head.headers['retry-after'], '30', `${label}: HEAD ${path} Retry-After`);
            const headTwin = await server.request('HEAD', `${path}.md`, { timeoutMs: 6000 });
            assert.equal(headTwin.status, 503, `${label}: HEAD ${path}.md is a 503`);
            assert.match(headTwin.headers['content-type'] || '', /^text\/markdown/, `${label}: HEAD ${path}.md is the Markdown twin`);
        };

        // Hung reads: every page answers fast. Two requests at once each read for themselves (neither is handed a read
        // that started before it); once those have hung past the limit, the page, its twins and its HEAD start no more.
        pages._clearCache();
        const [a, b] = await Promise.all([
            server.request('GET', '/rundown/t/fridges', { timeoutMs: 6000 }),
            server.request('GET', '/rundown/t/fridges', { timeoutMs: 6000 }),
        ]);
        assert.equal(a.status, 503);
        assert.equal(b.status, 503);
        assert.equal(calls.topic, 2, 'two requests at once each made their own read');
        for (const [path, , what, heading] of routes) await unavailable(path, what, heading, 'hung');
        for (const name of Object.keys(calls)) assert.equal(calls[name], name === 'topic' ? 2 : 1, `the hung ${name} read is still the only one`);
        const again = Date.now();
        const later = await server.request('GET', '/rundown/t/fridges', { timeoutMs: 6000 });
        assert.equal(later.status, 503);
        assert.ok(Date.now() - again < 1000, 'a page whose read has hung past its limit is unavailable at once');
        assert.equal(calls.topic, 2, 'and starts no read of its own');

        // A withdrawal that lands while a Rundown read hangs: main reads a raced page again, but a page whose read hung
        // carries no words to withdraw, so it is not read and waited for a second time.
        await unavailable('/rundown/t/withdrawn', 'this topic', 'The Rundown', 'withdrawn while hung');
        assert.equal(calls.topic, 3, 'the hung topic read raced by a withdrawal made one read of its own');

        // A read that fails is unavailable, not "not found".
        mode = 'fail';
        for (const k of Object.keys(calls)) calls[k] = 0;
        // (The hung reads are still in flight and shared until they settle, so these ask for other pages.)
        for (const [path, , what, heading] of routes) await unavailable(path.replace(/fridges|4242|goosely/, (x) => `${x}2`), what, heading, 'failed');
        assert.ok(Object.values(calls).every((n) => n >= 1), 'the failing reads ran');

        // The reads answer: the real page, which the next request reads again (an answer is not held past its request).
        mode = 'found';
        for (const k of Object.keys(calls)) calls[k] = 0;
        const topic = await server.request('GET', '/rundown/t/fridges3', { timeoutMs: 6000 });
        assert.equal(topic.status, 200);
        assert.match(topic.headers['cache-control'] || '', /^private, max-age=\d+, must-revalidate$/, 'a found Rundown page is kept by no shared cache');
        assert.match(topic.text, /<title>Fridges — The Rundown \| OpenVibe\.Live<\/title>/);
        const report = await server.request('GET', '/recap/4243', { timeoutMs: 6000 });
        assert.equal(report.status, 200);
        assert.match(report.text, /After-show report: Fridge stream/);
        assert.match(report.headers['cache-control'] || '', /^public, max-age=\d+, must-revalidate$/, 'a found report is still a public page');
        // A report strangers may not read tells nothing, as on main; its twin neither.
        shown = 'no';
        const hidden = await server.request('GET', '/recap/4244', { timeoutMs: 6000 });
        assert.doesNotMatch(hidden.text, /A cold night|Fridge stream|Fridges, all night/, 'a report a stranger may not read names nothing');
        assert.notEqual(hidden.status, 503, 'a report a stranger may not read is not "could not load"');
        const hiddenTwin = await server.request('GET', '/recap/4244.md', { timeoutMs: 6000 });
        assert.doesNotMatch(hiddenTwin.text, /A cold night|Fridge stream|Fridges, all night/, 'its twin names nothing either');
        // The check is part of the page's one bounded read: when it hangs the page is the 503 that names nobody, fast.
        shown = 'hang';
        shownCalls = 0;
        await unavailable('/recap/4245', 'this report', 'After-show report', 'check hung');
        const stalled = await server.request('GET', '/recap/4245', { timeoutMs: 6000 });
        assert.doesNotMatch(stalled.text, /A cold night|Fridge stream|Fridges, all night/, 'a report whose check hung names nothing');
        assert.equal(shownCalls, 1, 'the hung check is shared by the page, its twins and its HEAD');
        shown = 'yes';
        const episode = await server.request('GET', '/rundown/e/4243', { timeoutMs: 6000 });
        assert.equal(episode.status, 200);
        assert.match(episode.text, /<title>Night of fridges — Goosely \| The Rundown<\/title>/);
        const streamer = await server.request('GET', '/rundown/goosely3', { timeoutMs: 6000 });
        assert.equal(streamer.status, 200);
        assert.match(streamer.text, /<title>Goosely — The Rundown \| OpenVibe\.Live<\/title>/);
        pages._clearCache();
        mode = 'none';
        // Not found is still not found: the SPA fallback answers (an episode or report that is not there is a 404).
        const gone = await server.request('GET', '/rundown/e/4243', { timeoutMs: 6000 });
        assert.equal(gone.status, 404, 'an episode read that found nothing is a 404, the found answer was not kept');
        const goneReport = await server.request('GET', '/recap/4243', { timeoutMs: 6000 });
        assert.equal(goneReport.status, 404, 'a report that is not there is a 404');
        const goneTopic = await server.request('GET', '/rundown/t/fridges3', { timeoutMs: 6000 });
        assert.equal(goneTopic.status, 200, 'The Rundown routes its own topics in the app, as before');
        assert.doesNotMatch(goneTopic.text, /We could not load/, 'a topic that is not there is not "could not load"');
        const goneTwin = await server.request('GET', '/rundown/t/fridges3.md', { timeoutMs: 6000 });
        assert.notEqual(goneTwin.status, 503, 'a missing topic is not "could not load" in its twin either');
        assert.doesNotMatch(goneTwin.text, /Try again in a moment|could not be loaded/);
        assert.ok(calls.episode >= 2 && calls.topic >= 2 && calls.recap >= 2, 'each request read again');
        console.log('Rundown and recap pages with a stalled read: checks passed');
    } finally {
        temp.cleanup();
    }
}

run().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
