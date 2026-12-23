/*
   OpenVibe.Live — when a YouTube, Twitch or Kick account may be shown as freshly signed in on a restream sheet.

   A link saved earlier is not proof that the sign-in someone just started worked: the owner's YouTube reconnect
   (12-18) opened consent, closed the window, and the sheet kept showing the old "Connected as …" label. Only a
   sign-in that came back successfully counts, and the server proves it: every successful callback writes the
   connection again and raises its generation (server/db/database.js upsertPlatformConnection); nothing else does.

   One file for the browser (window.OVRestreamLink: the broadcast desk's restream sheet and the setup guide) and for
   the tests (require), so both sheets make the same decision.

     start(status, userId, statusFor) what the account looked like when the sign-in window opened; status loaded
                                      for another account (statusFor ≠ userId) leaves it unknown: nothing is fresh
     fromCallback(attempt, payload)   { kind: 'fresh', proof } | { kind: 'legacy' } | { kind: 'failed' } | { kind: 'stale' }
                                      stale: an earlier attempt's answer (same or older generation): keep waiting
     fromPoll(attempt, status, now)   a proof when the status shows a newer generation than at start, else null
     current(proof, status, userId)   the proof still describes this person's account as it is now, else null
     timeText(proof)                  "14:02", the sign-in's local time
     statusFeed()                     one page's /oauth/status answers: ask(userId) before a request, take(ticket,
                                      data, userIdNow) after it: { statusFor } (whom the answer is for: the server's
                                      user_id, else the person signed in for the whole request, else null), or null
                                      when an answer asked for later is already shown (an older one never replaces it)

   A link removed and made again is a new row whose generation starts at 1 again, so a sign-in is newer when its
   connection id is newer (ids only grow), or on the same connection when its generation is higher.
*/
(function (root) {
    'use strict';

    function gen(v) { const n = Number(v); return v != null && v !== '' && Number.isFinite(n) ? n : null; }
    function who(v) { return v != null ? String(v) : null; }

    function start(status, userId, statusFor) {
        const st = status || {};
        const who = userId != null ? String(userId) : null;
        return {
            platform: st.platform || null,
            userId: who,
            unknown: statusFor !== undefined && (statusFor != null ? String(statusFor) : null) !== who,
            connected: !!st.connected,
            generation: st.connected ? gen(st.generation) : null,
            connectionId: st.connected ? gen(st.connection_id) : null,
            username: st.username || '',
        };
    }

    function isNewer(attempt, generation, connectionId) {
        if (generation == null) return false;
        if (!attempt.connected || attempt.generation == null) return true;
        if (connectionId != null && attempt.connectionId != null && connectionId !== attempt.connectionId) {
            return connectionId > attempt.connectionId; // unlinked and linked again since the window opened
        }
        return generation > attempt.generation;
    }

    function proof(attempt, platform, generation, connectionId, username, at) {
        const t = typeof at === 'number' ? at : Date.parse(at);
        return { platform, userId: attempt.userId, generation, connectionId, username: username || '', at: Number.isFinite(t) ? new Date(t).toISOString() : null };
    }

    function fromCallback(attempt, payload) {
        if (!attempt || !payload) return { kind: 'stale' };
        if (payload.ok === false) return { kind: 'failed' };
        if (payload.ok !== true || payload.linked !== true) return { kind: 'stale' };
        if (attempt.platform && payload.platform !== attempt.platform) return { kind: 'stale' };
        if (attempt.unknown) return { kind: 'legacy' };
        const g = gen(payload.generation);
        // A server from before this change sends no generation: the link is real, but nothing proves it is this one.
        if (g == null) return { kind: 'legacy' };
        const c = gen(payload.connection_id);
        if (!isNewer(attempt, g, c)) return { kind: 'stale' };
        const p = proof(attempt, payload.platform, g, c, payload.username, payload.linked_at);
        return p.at ? { kind: 'fresh', proof: p } : { kind: 'legacy' };
    }

    function fromPoll(attempt, status, now) {
        if (!attempt || attempt.unknown || !status || !status.connected) return null;
        const g = gen(status.generation);
        const c = gen(status.connection_id);
        if (!isNewer(attempt, g, c)) return null;
        return proof(attempt, status.platform || attempt.platform, g, c, status.username, now != null ? now : Date.now());
    }

    function current(p, status, userId) {
        if (!p || !status || !status.connected) return null;
        if (p.userId !== (userId != null ? String(userId) : null)) return null;
        if (status.platform && p.platform && status.platform !== p.platform) return null;
        if (gen(status.generation) !== p.generation) return null;
        if (p.connectionId != null && gen(status.connection_id) !== p.connectionId) return null;
        if ((status.username || '') !== p.username) return null;
        return p;
    }

    function timeText(p) {
        if (!p || !p.at) return '';
        try { return new Date(p.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch { return ''; }
    }

    function statusFeed() {
        let asked = 0, shown = 0;
        return {
            ask(userId) { asked += 1; return { n: asked, userId: who(userId) }; },
            take(ticket, data, userIdNow) {
                if (!ticket || ticket.n < shown) return null;
                shown = ticket.n;
                const server = data && data.user_id != null ? who(data.user_id) : null;
                return { statusFor: server != null ? server : (who(userIdNow) === ticket.userId ? ticket.userId : null) };
            },
        };
    }

    const api = { start, fromCallback, fromPoll, current, timeText, statusFeed };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.OVRestreamLink = api;
})(typeof window !== 'undefined' ? window : this);
