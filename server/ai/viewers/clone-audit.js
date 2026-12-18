'use strict';

const { randomUUID } = require('node:crypto');
const db = require('../../db/database');

const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const NOTICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// A single verified Network link can name a recipient, never a handle or a local integer alone.
const linked = `WITH linked AS (
        SELECT MIN(subject_id) AS subject_id FROM linked_accounts
        WHERE service = 'network' AND user_id = ? HAVING COUNT(*) = 1
    ), canonical_link AS (
        SELECT subject_id FROM linked WHERE NOT EXISTS (
            SELECT 1 FROM linked_accounts other
            WHERE other.service = 'network' AND other.user_id <> ?
                AND other.subject_id = linked.subject_id
        )
    )`;

async function linkedSubject(liveId) {
    const row = await db.get(`${linked} SELECT subject_id FROM canonical_link`, [liveId, liveId]);
    return SUBJECT.test(row?.subject_id || '') ? row.subject_id : null;
}

/** The caller does any Chat/AI work first; only the local bot write and its audit share a transaction. */
async function commitClone(botFields, { actor, targetKind, targetId = null }) {
    return db.tx(async () => {
        const actorSubject = await linkedSubject(actor.id);
        const targetSubject = targetKind === 'user' ? await linkedSubject(targetId) : null;
        const bot = await db.createChannelAiBot(botFields);
        await db.run(`INSERT INTO ai_clone_staff_audit (
            bot_id, channel_user_id, actor_user_id, actor_role, actor_is_owner, actor_subject_id,
            target_kind, target_user_id, target_subject_id, notice_id, notice_state
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
            bot.id, botFields.channel_user_id, actor.id, actor.role, actor.isOwner, actorSubject,
            targetKind, targetId, targetSubject, targetSubject ? randomUUID() : null, targetSubject ? 'available' : 'unresolved',
        ]);
        return bot;
    });
}

// Use the verified signed-in subject AND its current unique binding in the read/write statement itself.
// An account change between application-level reads cannot redirect an old notice to a new account.
const recipient = `target_user_id = ? AND target_subject_id = ? AND notice_state = 'available'
    AND target_subject_id = (SELECT subject_id FROM canonical_link)`;

async function notice(viewer) {
    if (!SUBJECT.test(viewer.subject_id || '')) return null;
    const row = await db.get(`${linked} SELECT notice_id FROM ai_clone_staff_audit
        WHERE ${recipient} ORDER BY bot_id DESC LIMIT 1`, [viewer.id, viewer.id, viewer.id, viewer.subject_id]);
    return row ? { id: row.notice_id } : null;
}

async function dismiss(viewer, noticeId) {
    if (!SUBJECT.test(viewer.subject_id || '') || !NOTICE_ID.test(noticeId || '')) return;
    await db.run(`${linked} UPDATE ai_clone_staff_audit SET notice_state = 'dismissed', dismissed_at = clock_timestamp()
        WHERE notice_id = ? AND ${recipient}`, [viewer.id, viewer.id, noticeId, viewer.id, viewer.subject_id]);
}

async function list({ before, limit }) {
    return db.all(`SELECT bot_id, channel_user_id, actor_user_id, actor_role, actor_is_owner, actor_subject_id,
            target_kind, target_user_id, target_subject_id, scope, outcome, created_at, notice_state, dismissed_at
        FROM ai_clone_staff_audit ${before ? 'WHERE bot_id < ?' : ''} ORDER BY bot_id DESC LIMIT ?`,
    before ? [before, limit] : [limit]);
}

module.exports = { commitClone, notice, dismiss, list };
