'use strict';
// The offline card says each thing once and truly (plan §T.3, "Last live shown gracefully or not at all"; 11-29: the card
// repeated the header's "last live" and called an October recording "the last stream" while the last stream, not
// recorded, was four days ago). The real functions from public/js/app-channel.js run with small stand-ins.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-channel.js'), 'utf8');
const fnText = (name) => {
    const start = src.indexOf(`function ${name}(`);
    assert.ok(start >= 0, name);
    const end = src.indexOf('\n}\n', start);
    return src.slice(start, end + 2);
};
const host = { innerHTML: '', appendChild() {} };
const ctx = {
    window: {}, // no rerun player here: the ordinary offline screen
    document: { getElementById: () => host, createElement: () => ({ setAttribute() {} }) },
    esc: (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
    timeAgo: () => '4d ago', formatDuration: (s) => `0:${String(s).padStart(2, '0')}`, videoHref: (k, id) => `https://openvibe.video/watch?v=${id}`,
    _avatarInner: () => '', _stopOfflineCycler() {}, _fillOfflineExplore: () => null, thumbImg: () => '<img alt="">',
};
vm.createContext(ctx);
vm.runInContext(`${fnText('_lastLive')}\n${fnText('_renderOfflineScreen')}\nthis.render = _renderOfflineScreen;`, ctx);

const ch = { username: 'goosely', display_name: 'goosely' };
const seattle = { id: 6016, title: 'Seattle', duration_seconds: 9, created_at: '2026-10-26 01:31:55' };

// The header says when (last_session ended): the card does not repeat it; the recording is not that session's.
ctx.render(ch, { last_session: { title: 'Tent', ended_at: '2026-11-24 21:50:52', duration_seconds: 75, vod_id: null }, vods: [seattle], managed_streams: [{ last_live_at: '2026-11-24 21:50:52' }] });
assert.ok(!/last live/.test(host.innerHTML), 'the header already says when');
assert.ok(host.innerHTML.includes('latest recording') && !host.innerHTML.includes('the last stream'), 'an older recording is the latest recording, not the last stream');

// The recording is that session's: it is the last stream.
ctx.render(ch, { last_session: { title: 'Seattle', ended_at: '2026-10-26 01:32:04', duration_seconds: 9, vod_id: 6016 }, vods: [seattle] });
assert.ok(host.innerHTML.includes('the last stream'));

// No session on record (the header shows nothing): the card says when, once.
ctx.render(ch, { vods: [seattle], managed_streams: [{ last_live_at: '2026-10-26 01:32:04' }] });
assert.ok(/last live <time/.test(host.innerHTML) && host.innerHTML.includes('the last stream'), 'the card is the only place that says it');
console.log('channel-offline-honest: once, and true');
