'use strict';
/**
 * For the Restream tab on OpenRestream (test/openre-restream-tab.test.js, test/openre-restream-tab-chrome.test.js):
 * a stand-in of OpenRestream's destination and output calls (the shapes of its server/store/outputs.js publicDest and
 * publicOutput), installed on server/openre/openre-client.js, and a person with one Live row of each kind of
 * destination, moved there as OpenRestream's migration does (the same fields; the key sealed, only its last four shown).
 */
const db = require('../../server/db/database');
const client = require('../../server/openre/openre-client');

const iso = (liveText) => (liveText ? new Date(String(liveText).replace(' ', 'T') + 'Z').toISOString() : null);
const problem = (status, code, detail) => Object.assign(new Error(detail), { status, code, body: { code, detail } });

// OpenRestream's catalogue `captions` of the places Live offers (server/catalogue/*.json, captionsOf): a way, or why none.
const CAPTION_WAYS = {
    twitch: { ways: ['embedded'] },
    youtube: { ways: ['embedded', 'http'] },
    kick: { ways: [], why: 'Kick makes its own captions for selected channels and says there is nothing a streamer can send or set up, so OpenRestream sends none there.' },
    custom: { ways: [], why: 'We found no way Any RTMP, RTMPS or SRT server takes captions sent with a live stream, so OpenRestream sends none there.' },
};
const langOf = (raw) => {
    if (typeof raw !== 'string' || raw.length > 20 || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,3}$/.test(raw)) return null;
    try { return Intl.getCanonicalLocales(raw)[0]; } catch { return null; }
};

/**
 * `captions`: OpenRestream with OPENRE_CAPTIONS on (its store/outputs.js captionFields and checkCaptions): a place answers
 * captions, captions_lang and has_captions_url, takes them in POST and PATCH, and refuses them where its platform takes
 * none. Off (the default), as OpenRestream off: none of the three is answered and none is taken.
 */
function install({ captions = false } = {}) {
    const defs = new Map();       // Live slot id → OpenRestream stream id
    const dests = new Map();      // id → its row (with the key, which no answer carries)
    const outputs = [];           // { id, session_id, destination_id, desired, state, … }
    const calls = [];
    let n = 0;
    const at = () => new Date().toISOString();
    const pub = (d) => ({
        id: d.id, stream_id: d.stream_id, platform: d.platform, channel_ref: null, name: d.name, server_url: d.server_url,
        transport: /^srt:\/\//i.test(d.server_url) ? 'srt' : 'rtmp', has_stream_key: !!d.key, stream_key_hint: d.key && d.key.length > 4 ? `****${d.key.slice(-4)}` : null,
        has_srt_passphrase: !!d.pass, srt_latency_ms: d.srt_latency_ms ?? null, enabled: !!d.enabled, auto_start: !!d.auto_start, chat_read: false, chat_write: false,
        quality_preset: d.quality_preset || 'auto', custom_video_bitrate: d.custom_video_bitrate ?? null, custom_audio_bitrate: d.custom_audio_bitrate ?? null,
        custom_fps: d.custom_fps ?? null, custom_encoder_preset: d.custom_encoder_preset ?? null, shape: 'as_is', crop_x: null, hold_reason: null,
        consecutive_failures: d.consecutive_failures || 0, cooldown_until: d.cooldown_until || null,
        cooldown_ms: d.cooldown_until && Date.parse(d.cooldown_until) > Date.now() ? Date.parse(d.cooldown_until) - Date.now() : 0,
        last_error: d.last_error || null, last_failed_at: d.last_failed_at || null, created_at: d.created_at, updated_at: d.updated_at,
        // OpenRestream #686: where the key came from, and what the connected account could not do (never the key).
        stream_key_from: d.key ? (d.from || 'typed') : null, stream_key_note: d.note || null,
        ...(captions ? { captions: Boolean(d.captions), captions_lang: d.captions_lang || null, has_captions_url: Boolean(d.captions_url) } : {}),
    });
    const captionFields = (d, b) => {
        const bad = (msg) => problem(400, 'openre.invalid_field', msg);
        const f = {};
        if (b.captions !== undefined) f.captions = b.captions === true || b.captions === 'on' || b.captions === 1;
        if (b.captions_lang !== undefined) {
            const raw = b.captions_lang == null ? '' : String(b.captions_lang).trim();
            f.captions_lang = raw ? langOf(raw) : null;
            if (raw && !f.captions_lang) throw bad('captions_lang is the language of the lines to send there, such as en or pt-BR');
        }
        if (b.captions_url !== undefined && b.captions_url !== '__keep__') {
            const raw = b.captions_url == null ? '' : String(b.captions_url).trim();
            if (raw && d.platform !== 'youtube') throw bad('captions_url is only for youtube destinations');
            let u = null;
            try { u = new URL(raw); } catch { /* */ }
            if (raw && (!u || !['http:', 'https:'].includes(u.protocol) || u.username || u.hostname !== 'upload.youtube.com')) {
                throw bad('captions_url is the captions ingestion URL YouTube Studio shows for "POST captions to URL" (https://upload.youtube.com/…)');
            }
            f.captions_url = raw || null;   // sealed there; here only kept to answer has_captions_url
        }
        const row = { ...d, ...f };
        if (row.captions) {
            const { ways, why } = CAPTION_WAYS[row.platform] || CAPTION_WAYS.custom;
            if (!ways.length && b.captions === undefined) f.captions = false;
            else if (!ways.length) throw problem(400, 'openre.captions_not_here', why);
            else if (!row.captions_lang) throw bad('captions_lang: the language of the lines to send there, such as en');
        }
        return f;
    };
    const fields = (d, b) => {
        const cf = captions ? captionFields(d, b) : null;   // checked before anything is written, as there
        for (const k of ['name', 'server_url', 'srt_latency_ms', 'quality_preset', 'custom_video_bitrate', 'custom_audio_bitrate', 'custom_fps', 'custom_encoder_preset', 'enabled', 'auto_start']) {
            if (b[k] !== undefined) d[k] = b[k];
        }
        if (b.stream_key !== undefined && b.stream_key !== '__keep__') Object.assign(d, { key: b.stream_key || null, from: null, note: null });   // a typed key wins
        if (b.srt_passphrase !== undefined && b.srt_passphrase !== '__keep__') d.pass = b.srt_passphrase || null;
        if (cf) Object.assign(d, cf);
        if (typeof d.enabled !== 'boolean' || typeof d.auto_start !== 'boolean') throw new Error('on/off go to OpenRestream as booleans');
        d.updated_at = at();
        return d;
    };
    const own = (id, subject) => {
        const d = dests.get(id);
        if (!d) throw problem(404, 'openre.destination_not_found', 'no such destination');
        if (subject !== 'usr_01J0000000000000000000000T') throw problem(403, 'openre.not_owner', 'not yours');
        return d;
    };
    client.streamForSlot = async (slotId) => (defs.has(Number(slotId)) ? { id: defs.get(Number(slotId)), protocols: ['webrtc'] } : null);
    client.createStreamForSlot = async (slot) => { const id = `str_${slot.id}`; defs.set(Number(slot.id), id); calls.push({ createStream: slot.id }); return { id, protocols: ['webrtc'] }; };
    client.outputs = {
        list: async (streamId, { subject }) => { calls.push({ list: streamId, subject }); return [...dests.values()].filter((d) => d.stream_id === streamId).map(pub); },
        add: async (streamId, b, { subject }) => {
            calls.push({ add: streamId, body: { ...b }, subject });
            if (!/^(rtmps?|srt):\/\/[^/]/.test(String(b.server_url || ''))) throw problem(400, 'openre.invalid_destination_url', 'server_url must be an rtmp://, rtmps:// or srt:// address');
            // OpenRestream sends from its own servers: an address inside a home network is refused there (destination-url.js).
            if (/^[a-z]+:\/\/(10\.|192\.168\.|127\.)/.test(b.server_url)) throw problem(400, 'openre.invalid_destination_url', 'That address is inside a private network. OpenRe.Stream cannot send there.');
            const id = `dst_${String(++n).padStart(4, '0')}`;
            dests.set(id, fields({ id, stream_id: streamId, platform: b.platform, created_at: at(), enabled: true, auto_start: true }, b));
            return pub(dests.get(id));
        },
        update: async (id, b, { subject }) => { calls.push({ update: id, body: { ...b } }); return pub(fields(own(id, subject), b)); },
        remove: async (id, { subject }) => {
            own(id, subject);
            calls.push({ remove: id });
            if (outputs.some((o) => o.destination_id === id && o.state !== 'stopped')) throw problem(409, 'openre.destination_running', 'the destination is running');
            dests.delete(id);
        },
        start: async (id, { subject }) => {
            own(id, subject);
            calls.push({ start: id });
            const o = { id: `out_${++n}`, session_id: 'ses_live', destination_id: id, desired: 'run', state: 'pending', restart_attempts: 0, max_restart_attempts: 5 };
            outputs.push(o);
            return { output: o };
        },
        stop: async (id, { subject }) => {
            own(id, subject);
            calls.push({ stop: id });
            // Asked to stop at once; the worker lets go a moment later (a delete before that is refused).
            for (const o of outputs) if (o.destination_id === id && o.desired === 'run') { o.desired = 'stop'; setTimeout(() => { o.state = 'stopped'; }, 5); }
            return { stopping: 1 };
        },
        ofSession: async (sessionId) => outputs.filter((o) => o.session_id === sessionId),
    };

    /**
     * A Live slot's rows moved there as OpenRestream's migration does (its server/migrate-live.js input): the same
     * settings, and none of Live's run state (failures, pause, last error). `failures`: and the same failures recorded
     * there since (the Restream tab's tests draw a paused destination on both sides).
     */
    async function move(slotId, { failures = false } = {}) {
        const streamId = `str_${slotId}`;
        defs.set(Number(slotId), streamId);
        for (const r of await db.getRestreamDestinationsByManagedStream(slotId)) {
            const id = `dst_${String(++n).padStart(4, '0')}`;
            dests.set(id, {
                id, stream_id: streamId, platform: r.platform, name: r.name, server_url: r.server_url, key: r.stream_key, pass: r.srt_passphrase,
                srt_latency_ms: r.srt_latency_ms, enabled: !!r.enabled, auto_start: !!r.auto_start, quality_preset: r.quality_preset,
                custom_video_bitrate: r.custom_video_bitrate, custom_audio_bitrate: r.custom_audio_bitrate, custom_fps: r.custom_fps,
                custom_encoder_preset: r.custom_encoder_preset, created_at: at(), updated_at: at(),
                ...(failures ? { consecutive_failures: r.consecutive_failures, cooldown_until: iso(r.cooldown_until),
                    last_error: r.last_error, last_failed_at: iso(r.last_failed_at) } : {}),
            });
        }
    }
    return { defs, dests, outputs, calls, move };
}

const SUBJECT = 'usr_01J0000000000000000000000T';

/** The person (901), their slot, and one Live row of each kind of destination. → { userId, slotId, ids } */
async function person() {
    const d = db.getDb();
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (901, 'moved', 'Moved', 'x', 'streamer')").run();
    await d.prepare(`INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (901, 'network', '91', '${SUBJECT}')`).run();
    await db.ensureChannel(901);
    const chan = await db.getChannelByUserId(901);
    const slotId = Number((await db.createManagedStream({ user_id: 901, channel_id: chan.id, title: 'Studio', slug: 'studio', protocol: 'webrtc', streaming_method: 'browser', stream_key: 'slotkey901' })).lastInsertRowid);
    const yt = await db.upsertPlatformConnection(901, 'youtube', { platform_user_id: 'UCmoved', platform_username: 'Moved on YouTube', channel_url: 'https://youtube.com/@moved' });
    const add = async (f) => Number((await db.createRestreamDestination(901, { managed_stream_id: slotId, enabled: 1, ...f })).id);
    const ids = {
        youtube: await add({ platform: 'youtube', name: 'Moved on YouTube', server_url: 'rtmp://a.rtmp.youtube.com/live2', stream_key: 'yt-key-abcd-9911', auto_start: 1, connection_id: yt.id, channel_url: 'https://youtube.com/@moved' }),
        twitch: await add({ platform: 'twitch', name: 'Twitch', server_url: 'rtmps://live.twitch.tv/app', stream_key: 'fake-fake-fake-0077', auto_start: 1, chat_relay: 1, channel_url: 'https://twitch.tv/moved', quality_preset: 'high' }),
        kick: await add({ platform: 'kick', name: 'Kick', server_url: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app', stream_key: 'sk_us-west-2_kick42', auto_start: 0, chat_relay: 1, channel_url: 'https://kick.com/moved', powerchat_relay: 0 }),
        custom: await add({ platform: 'custom', name: 'My server', server_url: 'rtmp://ingest.example.test/live', stream_key: 'custom-key-5566', enabled: 0, custom_video_bitrate: 4500, custom_fps: 30, custom_encoder_preset: 'veryfast' }),
        srt: await add({ platform: 'custom', name: 'SRT box', server_url: 'srt://srt.example.test:9000', stream_key: 'srt-key-7788', srt_latency_ms: 400, srt_passphrase: 'a-long-srt-passphrase' }),
        paused: await add({ platform: 'twitch', name: 'Backup Twitch', server_url: 'rtmps://live.twitch.tv/app', stream_key: 'live_999_backupkey', auto_start: 1 }),
    };
    await d.prepare("UPDATE restream_destinations SET keep_title = 1, page_error = 'YouTube needs one more permission to change your title. Link YouTube again to give it.' WHERE id = ?").run(ids.youtube);
    await d.prepare("UPDATE restream_destinations SET consecutive_failures = 3, last_error = 'Twitch refused the stream key (403 Forbidden)', last_failed_at = ov_now(), cooldown_until = to_char((now() AT TIME ZONE 'UTC') + interval '6 hours', 'YYYY-MM-DD HH24:MI:SS') WHERE id = ?").run(ids.paused);
    return { userId: 901, slotId, ids, channelId: chan.id };
}

module.exports = { install, person, SUBJECT };
