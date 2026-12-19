'use strict';
/**
 * A channel's !sound commands work for people chatting on Twitch, Kick, YouTube and RobotStreamer, as they do for
 * OpenVibe accounts (12-16, the owner: "users on other platforms like twitch/kick/robotstreamer can't use emotes or
 * sound commands or combined sound/emote commands", one viewer's !sound played and another's showed as text).
 *
 * - Twitch/Kick/YouTube (chat-relay-service `_deliverToChat`) had no !sound handling at all: a registered !sound now
 *   goes to Chat as a channel-sound event, played as the relayed person, and its "!cmd" text is not mirrored too.
 * - RobotStreamer asked Chat with the cached peek, which answers null whenever the cache is cold (nearly always for
 *   a relayed chatter's occasional !sound); it now waits for Chat's answer.
 *
 *   node test/relay-sound-commands.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let failed = 0;
async function check(name, fn) {
    try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { failed += 1; console.log(`  ✗ ${name}\n      ${String(err && err.stack || err).split('\n').slice(0, 6).join('\n      ')}`); }
}

(async () => {
    const db = require('../server/db/database');
    db.getStreamById = async (id) => (id === 7 ? { id: 7, user_id: 70 } : null);
    db.getChannelByUserId = async () => null;
    const chatReads = require('../server/chat/chat-reads');
    const asked = [];
    chatReads.soundByCommand = async (owner, cmd) => { asked.push([owner, cmd]); return owner === 70 && cmd === 'honk' ? { command: 'honk' } : null; };
    chatReads.firstChat = async () => false;
    const relay = require('../server/integrations/chat-relay-service');
    const run = async (line, platform = 'twitch') => {
        const sent = [];
        const delivery = {
            moderate: async (kind) => { sent.push(['moderate', kind]); },
            message: (b) => { sent.push(['message', b.username, b.message]); return Promise.resolve(1); },
            after: () => {},
            event: async (target, frame) => { sent.push(['event', target, frame]); },
        };
        await relay._deliverToChat(delivery, { platform, streamId: 7 }, 'Fan', `[${platform === 'kick' ? 'Kick' : 'Twitch'}] Fan`, '#a78bfa', { avatar_url: 'https://example.test/a.png' }, line);
        return sent;
    };

    await check('a Twitch chatter\'s registered !sound is played by Chat as them, and its text is not mirrored too', async () => {
        const sent = await run('!honk 500p 0.5');
        const events = sent.filter((s) => s[0] === 'event');
        assert.strictEqual(events.length, 1);
        assert.deepStrictEqual(events[0][1], { kind: 'stream', id: 7 });
        assert.deepStrictEqual(events[0][2], {
            type: 'channel-sound', streamId: 7, command: 'honk', args: ['500p', '0.5'],
            relay: { username: '[Twitch] Fan', role: 'external', profile_color: '#a78bfa', avatar_url: 'https://example.test/a.png', sourcePlatform: 'twitch' },
        });
        assert.ok(!sent.some((s) => s[0] === 'message'), 'no raw "!honk" line beside the sound');
        assert.deepStrictEqual(asked.at(-1), [70, 'honk'], 'asked Chat about the channel owner\'s sounds');
    });

    await check('Kick too, and the command is case-insensitive', async () => {
        const sent = await run('!HONK', 'kick');
        const ev = sent.find((s) => s[0] === 'event');
        assert.ok(ev && ev[2].command === 'honk' && ev[2].relay.sourcePlatform === 'kick');
    });

    await check('a !word that is not a sound, and a ! inside a sentence, are ordinary lines', async () => {
        for (const line of ['!nothing', 'hello !honk', '!']) {
            const sent = await run(line);
            assert.ok(!sent.some((s) => s[0] === 'event' && s[2].type === 'channel-sound'), line);
            assert.deepStrictEqual(sent.filter((s) => s[0] === 'message'), [['message', '[Twitch] Fan', line]], line);
        }
    });

    await check('RobotStreamer waits for Chat\'s answer instead of a cold cached peek', async () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'integrations', 'robotstreamer-service.js'), 'utf8');
        assert.match(src, /if \(scmd && await chatReads\.soundByCommand\(stream\.user_id, scmd\)\) \{/);
        assert.ok(!/soundByCommandPeek/.test(src), 'no peek left in the relay path');
    });

    console.log(failed ? `\n${failed} failed` : '\nrelay-sound-commands: all checks passed');
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
