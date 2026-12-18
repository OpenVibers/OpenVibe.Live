'use strict';

const db = require('../../db/database');
const principal = require('../../net/network-principal');
const { OV_NETWORK_INTERNAL_URL } = require('../../utils/notify');

const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const PUSH_PATH = '/internal/notifications/push';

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

/** No POST retry: the existing Network endpoint is not idempotent for this notification type. */
async function sendNotice(subject, { auth = principal, fetchImpl = globalThis.fetch, timeoutMs = 3500 } = {}) {
    if (!SUBJECT.test(subject || '') || !auth.configured()) return 'not_sent';
    const controller = new AbortController();
    let timeout, wireStarted = false;
    try {
        return await Promise.race([
            new Promise(resolve => {
                timeout = setTimeout(() => {
                    controller.abort();
                    resolve(wireStarted ? 'unknown' : 'not_sent');
                }, timeoutMs);
            }),
            (async () => {
                const headers = await auth.headersFor(PUSH_PATH);
                if (controller.signal.aborted || !headers?.Authorization) return 'not_sent';
                wireStarted = true;
                const response = await fetchImpl(OV_NETWORK_INTERNAL_URL + PUSH_PATH, {
                    method: 'POST', signal: controller.signal, redirect: 'error', cache: 'no-store',
                    headers: { 'Content-Type': 'application/json', ...headers },
                    body: JSON.stringify({
                        subject, service: 'live', type: 'AI_CLONE_STAFF_NOTICE', category: 'moderation', silent: true,
                        title: 'A staff member created an AI chat viewer',
                        message: 'OpenVibe.Live staff created an AI chat viewer based on your chat activity. If you have a question, contact OpenVibe Support.',
                        url: 'https://openvibe.help/',
                    }),
                });
                if (response.status === 404) return 'unresolved';
                if ([400, 401, 403].includes(response.status)) return 'not_sent';
                if (!response.ok) return 'unknown';
                const body = await response.json();
                if (body?.ok === true && body.skipped === true) return 'skipped';
                return body?.ok === true && body.notification?.id ? 'sent' : 'unknown';
            })(),
        ]);
    } catch {
        return wireStarted ? 'unknown' : 'not_sent';
    } finally {
        clearTimeout(timeout);
    }
}

/** Claim delivery durably before dialing. A lost reply or crash is not a reason to send again. */
async function notifyClone(botId, { send = sendNotice } = {}) {
    let claimed = null;
    try {
        claimed = await db.get(`UPDATE ai_clone_staff_audit SET notice_state = 'attempting', notice_at = clock_timestamp()
            WHERE bot_id = ? AND notice_state = 'pending' RETURNING target_user_id, target_subject_id`, [botId]);
        if (!claimed) return;
        const current = await linkedSubject(claimed.target_user_id);
        const state = current && current === claimed.target_subject_id ? await send(current) : 'unresolved';
        await db.run(`UPDATE ai_clone_staff_audit SET notice_state = ?, notice_at = clock_timestamp()
            WHERE bot_id = ? AND notice_state = 'attempting'`, [state, botId]);
    } catch {
        // Keep the clone's already committed audit even if notice processing or its update fails.
        if (claimed) await db.run(`UPDATE ai_clone_staff_audit SET notice_state = 'unknown', notice_at = clock_timestamp()
            WHERE bot_id = ? AND notice_state = 'attempting'`, [botId]).catch(() => {});
        console.warn('[AI-Viewers] staff clone notice could not be confirmed');
    }
}

async function list({ before, limit }) {
    return db.all(`SELECT bot_id, channel_user_id, actor_user_id, actor_role, actor_is_owner, actor_subject_id,
            target_user_id, target_subject_id, scope, outcome, created_at, notice_state, notice_at
        FROM ai_clone_staff_audit ${before ? 'WHERE bot_id < ?' : ''} ORDER BY bot_id DESC LIMIT ?`,
    before ? [before, limit] : [limit]);
}

module.exports = { commitClone, notifyClone, list, sendNotice };
