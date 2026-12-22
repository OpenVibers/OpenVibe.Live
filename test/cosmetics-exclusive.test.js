'use strict';
// A one-of-a-kind cosmetic (fx_vegas, "Josh Vegas", 2026-10-22): it is in Live's catalog of renderers, so the person
// who holds it shows it in chat (getCosmeticProfile maps a worn alias through the catalog), but GET
// /api/cosmetics/catalog never lists it, and its
// class is drawn on the site by openvibe-shared's items.css (index.html links /shared/items.css; Live's own copy of the
// name effects left cosmetics.css with 4.290) and in the OBS chat overlay; its particles stay Live's (cosmetics.css).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

console.warn = () => {};
const cosmetics = require('../server/monetization/cosmetics');

(async () => {
    const vegas = cosmetics.COSMETICS.fx_vegas;
    assert.ok(vegas && vegas.exclusive === true && vegas.category === 'name_effect', 'fx_vegas is a one-of-a-kind name effect');
    // Its set: a particle, a hat and a voice, all one of a kind and valid for Inventory's kinds.
    const SET = { px_vegas: 'particle', hat_vegas: 'hat', voice_vegas: 'voice' };
    for (const [id, category] of Object.entries(SET)) {
        const c = cosmetics.COSMETICS[id];
        assert.ok(c && c.exclusive === true && c.category === category, `${id} is a one-of-a-kind ${category}`);
    }
    assert.ok(cosmetics.COSMETICS.px_vegas.chars.length <= 16 && /^px-[a-z]+$/.test(cosmetics.COSMETICS.px_vegas.cssClass), 'particle chars fit live.particle');
    assert.ok(['float', 'pulse', 'warp'].includes(cosmetics.COSMETICS.hat_vegas.animated) && cosmetics.COSMETICS.hat_vegas.hatChar.length <= 8, 'the hat fits live.hat');
    const v = cosmetics.COSMETICS.voice_vegas;
    assert.ok(v.pitch >= 0 && v.pitch <= 2 && v.rate >= 0.1 && v.rate <= 3, 'the voice fits live.voice');
    assert.match(vegas.cssClass, /^name-fx-[a-z]{2,24}$/, 'its class passes the pattern Chat and Network accept');

    const app = express();
    app.use('/api/cosmetics', require('../server/monetization/cosmetics-routes'));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/cosmetics/catalog`);
        const { catalog } = await res.json();
        const listed = Object.values(catalog).flat().map((c) => c.itemId);
        assert.ok(listed.includes('fx_galaxy'), 'the catalog still lists the others');
        for (const id of ['fx_vegas', 'px_vegas', 'hat_vegas', 'voice_vegas', 'fx_twofat', 'px_twofat', 'hat_twofat', 'voice_twofat']) assert.ok(!listed.includes(id), `${id}, one of a kind, is never listed`);
    } finally {
        server.close();
    }

    const index = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.ok(index.includes('href="/shared/items.css"'), 'the site links openvibe-shared\'s name effects');
    const particles = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'cosmetics.css'), 'utf8');
    const items = fs.readFileSync(path.join(__dirname, '..', 'node_modules', 'openvibe-shared', 'items.css'), 'utf8');
    const css = `${items}\n${particles}`;
    assert.ok(css.includes('.name-fx-vegas {') && css.includes('@keyframes nameFxVegasReel') && css.includes('@keyframes nameFxVegasJackpot'), 'shared items.css draws the Vegas effect');
    assert.ok(css.includes('.px-vegas .chat-particle'), 'Live cosmetics.css colours the Vegas particles');
    assert.ok(!css.includes('prefers-reduced-motion') && css.includes('html[data-ov-motion=off] .name-fx-vegas{filter:'), 'shared items.css: Calm plays the reels; with motion off the glow stays');
    // 2fat's set (2026-10-23): the bass drop, its equalizer and its particles; at rest on its glow with motion off.
    assert.ok(css.includes('.name-fx-twofat {') && css.includes('@keyframes nameFxTwofatThump') && css.includes('@keyframes nameFxTwofatEq'), 'shared items.css draws 2fat\'s effect');
    assert.ok(css.includes('.px-twofat .chat-particle'), 'Live cosmetics.css colours 2fat\'s particles');
    assert.ok(css.includes('html[data-ov-motion=off] .name-fx-twofat{filter:'), 'shared items.css: 2fat\'s effect rests on its glow with motion off');
    const obs = fs.readFileSync(path.join(__dirname, '..', 'public', 'obs', 'chat.html'), 'utf8');
    assert.ok(obs.includes('href="/shared/items.css"') && obs.includes('src="/shared/items.js"'), 'the overlay uses the shared name effects/hats/badges renderer');
    assert.ok(obs.includes('OpenVibeItems.decorate') && obs.includes('OpenVibeItems.apply') && obs.includes('data-ov-subject'), 'the overlay marks and redraws names through the shared renderer');
    assert.ok(!obs.includes('.name-fx-vegas') && !obs.includes('.name-fx-twofat') && !obs.includes('.name-fx-rainbow'), 'no inlined copy of the name effects');
    assert.ok(!obs.includes('.chat-hat') && !obs.includes('class="chat-hat'), 'no old emoji hat CSS or direct markup');
    assert.ok(obs.includes('decor-updated'), 'the overlay applies live decor updates');
    // 2fat's set is one of a kind like Vegas, and fits Inventory's kinds.
    const T = cosmetics.COSMETICS;
    for (const [id, category] of Object.entries({ fx_twofat: 'name_effect', px_twofat: 'particle', hat_twofat: 'hat', voice_twofat: 'voice' })) {
        assert.ok(T[id] && T[id].exclusive === true && T[id].category === category, `${id} is a one-of-a-kind ${category}`);
    }
    assert.match(T.fx_twofat.cssClass, /^name-fx-[a-z]{2,24}$/);
    assert.ok(T.px_twofat.chars.length <= 16 && /^px-[a-z]+$/.test(T.px_twofat.cssClass));
    console.log('cosmetics exclusive: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
