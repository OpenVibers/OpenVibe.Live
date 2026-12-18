/**
 * A live channel's stage game on its home card (Maticus, 12-04: "homepage thumbnails and previews show the raw camera
 * only"). A channel bound to an OpenVibe.Bot robot gets stage_live in /api/streams (Bot's tape player in its live mode),
 * and its card draws it over the picture: see-through, never a tap target, only Bot's own player.
 *
 *   node test/home-stage-live.test.js
 */
'use strict';
require('./helpers/no-db-guard.js');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.NODE_ENV = 'test';
delete process.env.LIVE_BOT_URL;

let failures = 0;
async function check(name, fn) {
    try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failures += 1; console.log(`  ✗ ${name}\n    ${e.stack}`); }
}

(async () => {
    const embed = require('../server/bot/embed');

    await check('a bound channel names Bot\'s live tape player; no robot, a bad id or the flag off: nothing', () => {
        process.env.LIVE_BOT_EMBED = '1';
        assert.strictEqual(embed.stageLiveUrl({ bot_robot_id: 'rob_01M8ZDK1F40YZEKE4A7M9Q2BHH' }), 'https://openvibe.bot/stage/tape/rob_01M8ZDK1F40YZEKE4A7M9Q2BHH?live=1');
        assert.strictEqual(embed.stageLiveUrl({ bot_robot_id: null }), null);
        assert.strictEqual(embed.stageLiveUrl({ bot_robot_id: 'rob_/../x' }), null);
        assert.strictEqual(embed.stageLiveUrl(null), null);
        delete process.env.LIVE_BOT_EMBED;
        assert.strictEqual(embed.stageLiveUrl({ bot_robot_id: 'rob_01M8ZDK1F40YZEKE4A7M9Q2BHH' }), null);
    });

    await check('the live list carries it per stream, from the channel it already reads', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'streaming', 'routes.js'), 'utf8');
        assert.match(src, /const stageLive = require\('\.\.\/bot\/embed'\)\.stageLiveUrl\(channel, s\);/);
        assert.match(src, /\.\.\.\(stageLive \? \{ stage_live: stageLive \} : \{\}\),/);
    });

    await check('the card draws only Bot\'s own live player, see-through and out of the way; never on an 18+ card', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-home.js'), 'utf8');
        const start = src.indexOf('function _stageLive(s) {');
        const end = src.indexOf('\n}\n', start) + 2;
        assert.ok(start > 0 && end > start);
        const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
        // eslint-disable-next-line no-new-func
        const stageLive = new Function('esc', `${src.slice(start, end)}; return _stageLive;`)(esc);
        const html = stageLive({ stage_live: 'https://openvibe.bot/stage/tape/rob_01M8ZDK1F40YZEKE4A7M9Q2BHH?live=1' });
        assert.match(html, /^<iframe class="stream-card-stage" src="https:\/\/openvibe\.bot\/stage\/tape\/rob_01M8ZDK1F40YZEKE4A7M9Q2BHH\?live=1" title="" aria-hidden="true" tabindex="-1" loading="lazy"/);
        for (const bad of ['javascript:alert(1)', 'https://openvibe.bot/panel/rob_01M8ZDK1F40YZEKE4A7M9Q2BHH', 'https://openvibe.bot/stage/tape/rob_x"><script>?live=1', 'http://openvibe.bot/stage/tape/rob_01M8ZDK1F40Y?live=1', null]) {
            assert.strictEqual(stageLive({ stage_live: bad }), '', String(bad));
        }
        assert.match(src, /\$\{isLive && !s\.is_nsfw \? _stageLive\(s\) : ''\}/);
        const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
        assert.match(css, /\.stream-card-thumb > \.stream-card-stage \{[^}]*z-index: 1;[^}]*color-scheme: light;[^}]*pointer-events: none;/);
    });

    if (failures) { console.log(`home-stage-live: ${failures} failed`); process.exit(1); }
    console.log('home-stage-live: all passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
