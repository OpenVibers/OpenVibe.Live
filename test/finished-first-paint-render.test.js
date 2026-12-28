'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseHTML } = require('linkedom');
const { OWN_LINKS, rawPage, publicPage, fallbackPage, finishHtml } = require('./helpers/finished-first-paint');
const doc = html => parseHTML(html).document;
function check(url, active, res) {
    const d = doc(res.html), before = doc(rawPage(url));
    assert.equal(d.querySelectorAll('#navbar-mount').length, 1);
    const mount = d.querySelector('#navbar-mount'), nav = mount.querySelector('nav[data-ov-hydrate]');
    assert.ok(nav?.getAttribute('data-ov-hydrate'), 'first paint contains a hydratable navbar');
    assert.equal(mount.querySelectorAll('nav[data-ov-hydrate]').length, 1);
    assert.ok(nav.querySelector('.ov-mark svg'), 'brand drawn');
    assert.ok(nav.querySelector('#openvibe-burger svg'), 'menu drawn');
    assert.ok(nav.querySelector('.openvibe-navbar-links svg'), 'link icons drawn');
    assert.ok(nav.querySelector('#openvibe-login-btn svg'), 'account control drawn');
    assert.deepEqual([...new Set([...nav.querySelectorAll('a.active')].map(a => a.getAttribute('href')))], active ? [active] : []);
    const fallback = [...mount.querySelectorAll('noscript nav a')].map(a => a.getAttribute('href'));
    for (const href of OWN_LINKS) assert.equal(fallback.filter(x => x === href).length, href === '/' ? 2 : 1, 'no-JS link ' + href);
    assert.equal(d.querySelectorAll('i:empty[data-ov-icon],i:empty[data-ov-brand]').length, 0);
    assert.deepEqual([...d.querySelectorAll('main .page.active')].map(x => x.id), [...before.querySelectorAll('main .page.active')].map(x => x.id));
    assert.deepEqual([...d.querySelectorAll('main .page[id]')].map(x => x.id), [...before.querySelectorAll('main .page[id]')].map(x => x.id));
    assert.equal(d.querySelectorAll('style[data-ov-first-nav]').length, 1);
    assert.ok(res.getHeader('content-security-policy-report-only'));
}
for (const [url, active] of [['/', '/'], ['/search', null], ['/content', '/content'], ['/moments', '/moments']]) {
    test(url + ' actual static document', () => {
        const { sent, res } = publicPage(url);
        assert.equal(sent, true);
        check(url, active, res);
    });
}
test('async public shell uses the same first paint', async () => {
    const { sent, res } = await fallbackPage('/search');
    assert.equal(sent, true);
    check('/search', null, res);
});
test('ordinary document without a navbar is not changed; absent file falls through', () => {
    const plain = '<html><body><p>Public fixture</p></body></html>';
    assert.equal(finishHtml(plain, '/search'), plain);
    assert.equal(publicPage('/search', 'does-not-exist-fixture.html').sent, false);
});
test('a trailing slash marks the same link, in the fallback shell and the document', async () => {
    const { sent, res } = await fallbackPage('/content/');
    assert.equal(sent, true);
    check('/content/', '/content', res);
    check('/moments/', '/moments', publicPage('/moments/').res);
});
test('a mount Shared refuses leaves the page as it was instead of an error', () => {
    for (const mount of ['<div id="navbar-mount"><p>edited</p></div>', '<div id="navbar-mount"><span>x</span><nav></nav></div>']) {
        const page = '<html><head></head><body>' + mount + '<main>Public fixture</main></body></html>';
        assert.equal(finishHtml(page, '/content'), page);
    }
    const once = publicPage('/content').res.html;
    assert.equal(finishHtml(once, '/content'), once, 'an already finished page is not finished twice');
});
