'use strict';

const db = require('../../db/database');

const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

/** Only a single verified Network link can name a recipient, never a handle or a local integer. */
async function linkedSubject(liveId) {
    const row = await db.get(`WITH linked AS (
            SELECT MIN(subject_id) AS subject_id FROM linked_accounts
            WHERE service = 'network' AND user_id = ? HAVING COUNT(*) = 1
        )
        SELECT subject_id FROM linked WHERE NOT EXISTS (
            SELECT 1 FROM linked_accounts other
            WHERE other.service = 'network' AND other.user_id <> ?
                AND other.subject_id = linked.subject_id
        )`, [liveId, liveId]);
    return SUBJECT.test(row?.subject_id || '') ? row.subject_id : null;
}

/** The caller does any Chat/AI work first; only the local bot write and its audit share a transaction. */
async function commitClone(botFields, { actor, targetId }) {
    return db.tx(async () => {
        const actorSubject = await linkedSubject(actor.id);
        const targetSubject = await linkedSubject(targetId);
        // Pending is a durable intent, not a send. Network's current push endpoint cannot exclude
        // both immediate email and digest, so Live makes no delivery request.
        const bot = await db.createChannelAiBot(botFields);
        await db.run(`INSERT INTO ai_clone_staff_audit (
            bot_id, channel_user_id, actor_user_id, actor_role, actor_is_owner, actor_subject_id,
            target_user_id, target_subject_id, notice_state
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
            bot.id, botFields.channel_user_id, actor.id, actor.role, actor.isOwner, actorSubject,
            targetId, targetSubject, targetSubject ? 'pending' : 'unresolved',
        ]);
        return bot;
    });
}

async function list({ before, limit }) {
    return db.all(`SELECT bot_id, channel_user_id, actor_user_id, actor_role, actor_is_owner, actor_subject_id,
            target_user_id, target_subject_id, scope, outcome, created_at, notice_state
        FROM ai_clone_staff_audit ${before ? 'WHERE bot_id < ?' : ''} ORDER BY bot_id DESC LIMIT ?`,
    before ? [before, limit] : [limit]);
}

module.exports = { commitClone, list };
