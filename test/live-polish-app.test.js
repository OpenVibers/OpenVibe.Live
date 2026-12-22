'use strict';
// M2-1220-B L2 (app pages): the polish-audit fixes as assertions —
//  - channel: viewer badge and DVR live button are 44px targets (including the
//    .video-controls overrides), bot switch/icon buttons 44px, social/AI chips >= 12px text;
//  - dashboard copy button, docs tabs/arrows/copy buttons, search type pills: 44px targets;
//  - featured hero: avatar/inner-chat labels >= 12px text;
//  - global: small/coin/tts buttons 44px, signed-in navbar avatar 44px, chat-header buttons a stable 32px,
//    keyboard focus in the player bar shows it.
// Reverting any of those changes fails this suite (verified against origin/main copies).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const cssRule = (css, sel) => { const m = css.match(new RegExp(sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}')); return m ? m[1] : ''; };
const pxOf = (rule) => { const m = rule.match(/font-size:\s*([\d.]+)rem/); return m ? Number(m[1]) * 16 : 0; };

{
    const ch = read('public/css/features/channel.css');
    assert.match(cssRule(ch, 'button.viewer-badge'), /min-height:\s*44px/, 'channel: viewer-count button is a 44px target');
    assert.match(cssRule(ch, '.video-controls .viewer-badge, .video-controls .uptime-badge'), /height:\s*44px/, 'channel: video-controls badges are 44px (the override that kept them 28px)');
    assert.match(cssRule(ch, '.video-controls .viewer-badge, .video-controls .uptime-badge'), /min-height:\s*44px/, 'channel: video-controls badges min-height 44px');
    assert.match(cssRule(ch, '.video-controls .dvr-live-btn'), /height:\s*44px\s*!important/, 'channel: DVR live button is 44px tall');
    assert.match(cssRule(ch, '.ch-bot-switch button'), /min-height:\s*44px/, 'channel: bot switch buttons are 44px targets');
    assert.match(cssRule(ch, '.ch-bot-icon'), /width:\s*44px/, 'channel: bot icon buttons are 44px wide');
    assert.match(cssRule(ch, '.ch-bot-icon'), /height:\s*44px/, 'channel: bot icon buttons are 44px tall');
    assert.ok(pxOf(cssRule(ch, '.ch-social-chips > span')) >= 12, 'channel: social chips text >= 12px');
    assert.ok(pxOf(cssRule(ch, '.ai-tl-title-ai')) >= 12, 'channel: AI title chip text >= 12px');
    assert.match(cssRule(ch, '#page-channel :is(.ch-info-bar-right, .ch-actions) :is(.ch-action, .ovk-ask) :is(svg, i)'), /width:\s*20px/, 'channel: Share/Ask action glyphs are 20px beside their words (was capped at 16px)');
}

{
    const dash = read('public/css/features/dashboard.css');
    assert.match(cssRule(dash, '.pc-copy-btn'), /min-height:\s*44px/, 'dashboard: copy button is a 44px target');
}

{
    const docs = read('public/css/features/docs.css');
    assert.match(cssRule(docs, '.docs-tab-arrow'), /width:\s*44px/, 'docs: tab arrows are 44px wide');
    assert.match(cssRule(docs, '.docs-tab-arrow'), /min-height:\s*44px/, 'docs: tab arrows are 44px tall');
    assert.match(cssRule(docs, '.docs-tab'), /min-height:\s*44px/, 'docs: tabs are 44px targets');
    assert.match(cssRule(docs, '#docs-copy-btn, #docs-copy-section-btn'), /min-height:\s*44px/, 'docs: copy buttons are 44px targets');
}

{
    const search = read('public/css/features/search.css');
    assert.match(cssRule(search, '.ls-type'), /min-height:\s*44px/, 'search: type pills are 44px targets');
    assert.match(cssRule(search, '.ls-type'), /min-width:\s*44px/, 'search: type pills are 44px wide (the short All label measured 41.7px)');
}

{
    const feat = read('public/css/features/featured.css');
    assert.ok(pxOf(cssRule(feat, '.hf-who .stream-card-avatar')) >= 12, 'featured: hero avatar letters >= 12px');
    assert.ok(pxOf(cssRule(feat, '.hf-lc-head')) >= 12, 'featured: live-chat head label >= 12px');
}

{
    const style = read('public/css/style.css');
    assert.match(cssRule(style, '.btn-small'), /min-height:\s*44px/, 'global: small buttons are 44px targets');
    assert.match(cssRule(style, '.btn-openvibe-bucks-mini'), /min-height:\s*44px/, 'global: bucks mini button is a 44px target');
    assert.match(cssRule(style, '.chat-tts-toggle'), /min-width:\s*44px/, 'global: TTS toggle is 44px wide');
    const toolsRow = cssRule(style, '.pc-tools-row > button');
    assert.match(toolsRow, /min-width:\s*44px/, 'global: chat tools-row buttons are 44px wide (the row rule out-specified the per-class minimums at 34px)');
    assert.match(toolsRow, /height:\s*44px/, 'global: chat tools-row buttons are 44px tall');
    assert.ok(!/\.video-controls > \.dvr-time-display,\s*\.video-controls > \.viewer-badge/.test(style), 'global: viewer badge is out of the shrink-to-zero readout group');
    assert.match(cssRule(style, '.video-controls > .viewer-badge'), /min-width:\s*44px/, 'global: viewer badge keeps a 44px floor in the player bar');
    assert.match(cssRule(style, '.chat-input-area .chat-tools-row'), /min-height:\s*48px/, 'global: tools row reserves 48px incl. padding (44px buttons + 4px top padding, border-box)');
    const chCss = read('public/css/features/channel.css');
    assert.ok(chCss.includes('.video-controls { padding: 4px 6px 6px; flex-wrap: wrap; }'), 'channel: at <=480px the player bar may wrap rather than push fullscreen out (rewound DVR + bot + long badge text)');
    assert.ok(chCss.includes('.video-controls .viewer-badge { padding: 0 7px; max-width: 88px; overflow: hidden; }'), 'channel: at <=480px the viewer badge caps and ellipsises instead of pushing fullscreen out');
    assert.match(cssRule(style, '.chat-tts-toggle'), /min-height:\s*44px/, 'global: TTS toggle is 44px tall');
    assert.match(cssRule(style, '.btn-openvibe-coins-mini'), /min-height:\s*44px/, 'global: coins mini button is a 44px target');
    // Review of 3611f545: CI's Chrome measured Pop Out Chat 30.39x27.52 (its height was the system font's line box).
    const headBtn = cssRule(style, '.chat-settings-btn');
    assert.match(headBtn, /min-width:\s*32px/, 'global: chat-header buttons (Pop Out Chat) have a stable 32px width floor');
    assert.match(headBtn, /min-height:\s*32px/, 'global: chat-header buttons (Pop Out Chat) have a stable 32px height floor');
    assert.match(headBtn, /line-height:\s*1;/, 'global: chat-header buttons do not take their height from the font line box');
    assert.match(read('public/css/features/channel.css'), /\.chat-settings-btn\[onclick\^="popoutStreamChat"\] \{ display: none; \}/, 'channel: the phone sheet still hides the popout opener');
    assert.ok(/\.video-container \.video-overlay:has\(:focus-visible\)[^{]*\{\s*opacity:\s*1;/.test(style), 'global: keyboard focus in the player bar shows the hidden overlay');
    assert.ok(style.includes('.video-container:fullscreen .video-overlay:has(:focus-visible)'), 'global: ... in fullscreen too');
    const avatar = cssRule(style, '.openvibe-navbar.navbar .openvibe-navbar-avatar');
    assert.match(avatar, /width:\s*44px/, 'global: signed-in navbar avatar override is 44px wide (was 36px)');
    assert.match(avatar, /height:\s*44px/, 'global: signed-in navbar avatar override is 44px tall');
}

console.log('live-polish-app: channel, dashboard, docs, search, featured and global targets/text pass');
