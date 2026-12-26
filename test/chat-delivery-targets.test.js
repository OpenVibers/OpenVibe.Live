'use strict';

// Live's chat pushes (server/chat/chat-delivery.js) only name targets OpenVibe.Chat's events ingress accepts.
// Chat's POST /internal/chat/events takes stream, channel, owner-streams, global and all (its internal-ingress.js
// TARGETS) and answers 400 for anything else; a direct message is a POST /internal/chat/messages with
// dm:{to_user_id}, which Chat persists and checks. The old sendDm helper pushed to a one-user `user` target, which
// Chat refuses, so it is gone and no producer may bring the target back.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CHAT_EVENT_TARGETS = new Set(['stream', 'channel', 'owner-streams', 'global', 'all']);

(async () => {
    const client = require('../server/chat/chat-client');
    const sent = [];
    client.event = async (body) => { sent.push(body); return { ok: true }; };
    const delivery = require('../server/chat/chat-delivery');

    // 1. No helper for a target Chat refuses.
    assert.strictEqual(delivery.sendDm, undefined, 'chat-delivery exports no sendDm (Chat has no one-user event target)');

    // 2. Every push helper Live keeps sends a target Chat's ingress accepts.
    await delivery.broadcastToStream(7, { type: 'system', message: 's' });
    await delivery.broadcastToChannelRoom(3, 7, { type: 'system', message: 'c' });
    await delivery.broadcastGlobal({ type: 'system', message: 'g' });
    await delivery.broadcastAll({ type: 'system', message: 'a' });
    assert.strictEqual(sent.length, 4, 'each push reached the events ingress once');
    for (const b of sent) assert.ok(CHAT_EVENT_TARGETS.has(b.target.kind), `target ${b.target.kind} is one Chat accepts`);

    // 3. Nothing under server/ or scripts/ calls sendDm or pushes an event to a `user` target.
    const offenders = [];
    for (const top of ['server', 'scripts']) {
        (function walk(dir) {
            if (!fs.existsSync(dir)) return;
            for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
                const p = path.join(dir, e.name);
                if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); continue; }
                if (!p.endsWith('.js')) continue;
                const src = fs.readFileSync(p, 'utf8');
                const rel = path.relative(ROOT, p);
                if (/\bsendDm\b/.test(src)) offenders.push(`${rel}: sendDm`);
                if (/\bevent\(\s*\{\s*kind:\s*['"]user['"]/.test(src)) offenders.push(`${rel}: an event to a 'user' target`);
            }
        })(path.join(ROOT, top));
    }
    assert.deepStrictEqual(offenders, [], `Live still pushes to a target Chat refuses:\n${offenders.join('\n')}`);

    console.log('chat delivery targets: no sendDm, every push names a target Chat accepts — all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
