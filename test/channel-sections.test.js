'use strict';
/**
 * The channel page's sections are all in the page's HTML, for search engines and readers without scripts; a person sees
 * one at a time, chosen in the row above them (a phone since 11-11, every width since 12-27). A section with nothing in
 * it is hidden with its tab.
 *
 *   node test/channel-sections.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'fragments', 'channel.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-channel.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'channel.css'), 'utf8');

const below = html.slice(html.indexOf('<div class="channel-below-fold">'));
assert.ok(!/role="tab(list|panel)?"/.test(below), 'no tab roles under the player: the row is a jump bar');
assert.match(below, /<nav class="ch-tabs ch-jump" id="ch-tabs" aria-label="Channel sections">/);

const SECTIONS = ['about', 'videos', 'agents', 'clips', 'pastes', 'media', 'ai-timeline', 'analytics'];
for (const tab of SECTIONS) {
    assert.match(below, new RegExp(`<section class="ch-tab-panel" id="ch-panel-${tab}" aria-labelledby="ch-h-${tab}">`), `${tab} is a section`);
    assert.match(below, new RegExp(`id="ch-h-${tab}"`), `${tab} has its own heading`);
    assert.match(below, new RegExp(`switchChannelTab\\('${tab}', this, true\\)`), `${tab}'s jump link scrolls to it`);
}
// Clips taken remains reachable through a real filter and old bookmarks, not a duplicate jump link.
assert.doesNotMatch(below, /class="ch-tab"[^>]*data-tab="clips-taken"/);
assert.match(below, /<select id="ch-clip-kind"[^>]*onchange="setChannelClipMode\(this.value\)"/);
assert.match(below, /<option id="ch-clip-taken-option" value="taken">Clips taken<\/option>/);
assert.match(below, /<section class="ch-clip-mode" id="ch-panel-clips-taken"[^>]*hidden>/);
assert.match(js, /if \(tab === 'clips-taken'\) \{ setChannelClipMode\('taken'\); tab = 'clips'; \}/);
for (const fold of ['ai-timeline', 'analytics']) assert.match(below, new RegExp(`<details class="ch-fold" data-ch-fold="${fold}">`), `${fold} is a counted fold`);

// Every section shows on the channel page; only an empty one (its link hidden) is hidden, and the dashboard keeps its tabs.
assert.match(css, /#page-channel \.ch-tab-panel \{ display: block;/);
assert.ok(!/#page-channel \.ch-tab-panel \{[^}]*display: none/.test(css), 'no channel section is display:none by rule');
assert.match(js, /panel\.hidden = b\.style\.display === 'none';/, 'a section hides only with its jump link');
// Tabs on a phone (ask 367): a section not chosen never shows, whatever a later rule says (11-12: the rails' two-id grid
// outranked the one-id hiding, so Videos, Clips, Clips taken and Pastes showed under About with no heading); and every
// section keeps its heading there (the owner: "they need a nice header with icon").
assert.match(css, /#page-channel\.ch-tabbed \.ch-tab-panel:not\(\.is-current\) \{ display: none !important; \}/);
assert.ok(!/\.ch-tabbed[^{}]*\.ch-sec-h[^{}]*\{[^}]*display: none/.test(css), 'no heading is hidden in tabs');
assert.ok(!/\.ch-tabbed[^{}]*\.ch-fold > summary \{[^}]*display: none/.test(css), 'a fold\'s heading shows in tabs');
for (const tab of SECTIONS) {
    const h = below.match(new RegExp(`<h2 class="ch-sec-h" id="ch-h-${tab}">([\\s\\S]*?)</h2>`));
    assert.ok(h && /class="fa-solid [a-z-]+ ch-sec-ic"/.test(h[1]), `${tab}'s heading has its icon tile`);
}
assert.match(js, /function _watchChannelSections\(\)/);
assert.match(js, /function _chIsTabbed\(\) \{ return true; \}/, 'tabs at every width');
// Two pages by themselves, then a button: the end of the list can be reached.
assert.match(js, /const CHANNEL_AUTO_PAGES = 2;/);
assert.match(js, /_railAuto \|\| 0\) >= CHANNEL_AUTO_PAGES\) \{ manual\('Show more'\); return; \}/);
// Every tool's words are inside its label, so the button is sized for them (Manage lay over the next button, 12-27).
assert.ok(!/<\/i> Manage<\/summary>/.test(below) && (below.match(/<span class="ch-ib-t">Manage<\/span>/g) || []).length === 3);
assert.match(js, /new IntersectionObserver\([\s\S]{0,200}_ensureChannelSection\(e\.target\.id\.replace\('ch-panel-', ''\), true\)/, 'a section loads as it nears the screen');
assert.match(js, /if \(passing && \(tab === 'analytics' \|\| tab === 'ai-timeline'\)\) return;/, 'the folds load when opened, not on the way past');
// Every inline handler in the fragment parses (11-07: a stray backslash, onclick=\"...\", broke every jump link).
assert.ok(!/onclick=\\"/.test(html), 'no backslash-escaped onclick attributes');
const handlers = [...html.matchAll(/\son(click|change|input|submit)="([^"]*)"/g)].map((m) => m[2]);
assert.ok(handlers.length > 9, 'the handlers were found');
handlers.forEach((code) => assert.doesNotThrow(() => new Function('event', code), `the handler parses: ${code.slice(0, 80)}`));
// The loading sentinel a rail adds is a status, so its name is allowed and read out (axe aria-prohibited-attr, 11-15).
assert.match(js, /sentinel\.setAttribute\('role', 'status'\);\s*sentinel\.setAttribute\('aria-label', 'Loading more items'\);/);
console.log('channel sections: every section in the page, one shown at a time, two counted folds, every handler parses');
