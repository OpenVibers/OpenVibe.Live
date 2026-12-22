/**
 * Shared player preferences in the Live player (M25, public/js/stream-player.js): a volume/mute
 * choice synced through OVPlayerPrefs beats the per-site saved copy, setVolume mirrors user
 * changes back into prefs (but never programmatic applies), and applying prefs touches only
 * the dimensions the person actually chose.
 *
 *   node test/player-prefs-live.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-player.js'), 'utf8');
function extract(name) {
    const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
    assert.ok(m, `${name}() must exist`);
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (src[i] === '(') parens++; else if (src[i] === ')') parens--; }
    i = src.indexOf('{', i);
    for (let depth = 0; i < src.length; i++) {
        if (src[i] === '{') depth++; else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(m.index, i + 1); }
    }
    throw new Error(`unbalanced ${name}`);
}

function makeWorld(prefsState, embedForce = false) {
    const ls = new Map(Object.entries({ openvibe_player_volume: '80', openvibe_player_muted: '0' }));
    const sets = [];
    const video = { volume: 0.8, muted: false };
    const slider = { value: '80' };
    const volBtn = { innerHTML: '' };
    const P = prefsState == null ? undefined : {
        _state: () => ({ v: { ...prefsState } }),
        get: (k) => prefsState[k],
        set: (k, v) => { sets.push([k, v]); prefsState[k] = v; },
        on: () => {},
    };
    const ctx = {
        Math, Number,
        playerType: 'webrtc', player: null, dvrState: { isLive: true },
        _jsmpegSetVolume: () => {},
        PLAYER_VOLUME_KEY: 'openvibe_player_volume', PLAYER_MUTED_KEY: 'openvibe_player_muted',
        localStorage: {
            getItem: (k) => (ls.has(k) ? ls.get(k) : null),
            setItem: (k, v) => ls.set(k, String(v)),
        },
        document: {
            getElementById: (id) => (id === 'video-element' ? video : id === 'volume-slider' ? slider : id === 'btn-volume' ? volBtn : null),
        },
        window: { OVPlayerPrefs: P, OVChannelEmbedForceMuted: embedForce || undefined },
    };
    vm.createContext(ctx);
    vm.runInContext(['setVolume', 'getSavedVolume', 'getSavedMuted', 'getSavedPlayerAudioState', '_prefsAudioApply'].map(extract).join('\n'), ctx);
    return { ctx, ls, sets, video, slider, volBtn, run: (c) => vm.runInContext(c, ctx) };
}

// Without prefs (pre-pin): the per-site saved copy behaves exactly as before.
{
    const w = makeWorld(null);
    assert.strictEqual(w.run('getSavedVolume()'), 80);
    assert.strictEqual(w.run('getSavedMuted()'), false);
}

// With prefs choices stored: they win over the per-site copy.
{
    const w = makeWorld({ volume: 0.4, mute: true });
    assert.strictEqual(w.run('getSavedVolume()'), 40, 'the synced volume beats the per-site 80');
    assert.strictEqual(w.run('getSavedMuted()'), true, 'the synced mute beats the per-site unmuted');
}

// A user volume change mirrors into prefs (and the legacy keys); a programmatic apply does not.
{
    const w = makeWorld({ volume: 0.4, mute: false });
    w.run('setVolume(0.6)');
    assert.deepStrictEqual(w.sets, [['volume', 0.6]], 'the user change mirrors once');
    assert.strictEqual(w.ls.get('openvibe_player_volume'), '60', 'the legacy key still written');
    w.sets.length = 0;
    w.run('setVolume(0.2, { persistLevel: false })');
    assert.deepStrictEqual(w.sets, [], 'a programmatic apply never mirrors (no echo loop)');
}

// Applying prefs touches only the chosen dimensions: mute-only prefs keep the legacy volume.
{
    const w = makeWorld({ mute: true });
    w.run('_prefsAudioApply()');
    assert.strictEqual(w.video.muted, true, 'the synced mute applies');
    assert.strictEqual(w.video.volume, 0, 'setVolume zeroes the element while muted (its own semantics)');
    assert.strictEqual(w.slider.value, 80, 'the slider keeps the legacy 80, not the 1.0 prefs default');
}

// An embed's forced mute beats a synced unmuted choice: applying prefs must not unmute
// an embed without user interaction (22:21).
{
    const w = makeWorld({ volume: 0.4, mute: false }, true);
    w.run('_prefsAudioApply()');
    assert.strictEqual(w.video.muted, true, 'an embed stays muted even when the synced choice is unmuted');
    assert.strictEqual(w.run('getSavedMuted()'), true, 'getSavedMuted agrees in an embed');
}

// Direct fallback popup Listen survives both versions of a saved mute and prefs arriving mid-session.
// A user or autoplay fallback mute only changes this small player, never the browser/account setting.
for (const prefs of [null, { mute: true, volume: 0 }]) {
    const w = makeWorld(prefs);
    w.ls.set('openvibe_player_muted', '1');
    w.ls.set('openvibe_player_volume', '0');
    w.ctx.window.OVChannelEmbedMuted = false;
    assert.strictEqual(w.run('getSavedMuted()'), false, 'popup Listen wins over saved mute at startup');
    assert.strictEqual(w.run('getSavedPlayerAudioState().volume'), 0.75, 'active Listen is not silent at an old zero volume');
    if (prefs) {
        w.run('_prefsAudioApply()');
        assert.strictEqual(w.video.muted, false, 'the loaded prefs cannot mute explicit popup sound');
        assert.strictEqual(w.video.volume, 0.75);
    }
    w.ctx.window.OVChannelEmbedMuted = true;
    w.run('setVolume(0.35, { muted: true })');
    assert.strictEqual(w.video.muted, true);
    assert.deepStrictEqual([...w.ls], [['openvibe_player_volume', '0'], ['openvibe_player_muted', '1']]);
    assert.deepStrictEqual(w.sets, [], 'embed actions do not save preferences elsewhere');
}

console.log('player-prefs-live: synced volume/mute win, user changes mirror, programmatic applies don\u2019t, partial prefs are partial');
