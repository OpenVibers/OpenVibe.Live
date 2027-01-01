const db = require('../db/database');
const { labelUserId, verifiedNamesByUserId } = require('../auth/request-labels');
const downloader = require('./media-downloader');
const https = require('https');
const http = require('http');

// The address policy for URLs strangers submit lives in server/net/egress.js: it is enforced at
// connect time (no second DNS resolution to rebind), on every redirect, and — through a loopback
// proxy set in yt-dlp's environment — on the connections yt-dlp and ffmpeg make themselves.
const egress = require('../net/egress');
const { publicMediaRequest } = require('../web/serializers');
// A lookup that may answer later: the resolver timed out or failed (EAI_AGAIN, ETIMEOUT, ESERVFAIL…), not "no such name".
const DNS_FINAL = new Set(['ENOTFOUND', 'ENODATA', 'EGRESS_DENIED']);
async function assertFetchableUrl(url) {
    try { await egress.assertPublicUrl(url); }
    catch (e) {
        if (e && e.code === 'EGRESS_DENIED') throw new Error('That address is not reachable from here');
        const err = new Error('Could not resolve that host');
        if (e && e.code && !DNS_FINAL.has(e.code)) err.transient = true;
        throw err;
    }
}

// A failure report's text without a trailing "Refunded." (any case, any whitespace round it). Linear in the text's
// length: the text comes from a channel manager's request body (up to 1 MiB), and a backtracking pattern such as
// /\s*Refunded\.\s*$/ takes quadratic time on a long run of spaces, holding the event loop for everyone.
const REFUNDED_SUFFIX = 'refunded.';
function withoutRefundedSuffix(message) {
    let text = String(message || '').trimEnd();
    if (text.length >= REFUNDED_SUFFIX.length && text.slice(-REFUNDED_SUFFIX.length).toLowerCase() === REFUNDED_SUFFIX) {
        text = text.slice(0, -REFUNDED_SUFFIX.length).trimEnd();
    }
    return text || 'Playback failed';
}

const DEFAULTS = {
    enabled: 1,
    request_cost: 25,
    max_per_user: 3,
    max_duration_seconds: 600,
    allow_youtube: 1,
    allow_vimeo: 1,
    allow_direct_media: 1,
    auto_advance: 1,
    cost_mode: 'flat',
    cost_per_minute: 5,
    // What a request costs, and in what. Flat vs per-minute already existed, but the
    // charge was hardwired to OpenCoins, so a streamer had no way to run requests free
    // or price them in anything else.
    //   free      — no charge
    //   opencoins — network-wide wallet (default; previous behaviour)
    //   vibes     — paid currency, credited to the streamer as a donation
    //   points    — this channel's own points
    currency: 'opencoins',
    allow_live: 0,
    download_mode: 'stream',  // 'stream' = extract URL, 'download' = download file to disk
};

// The error an OpenCoins charge with no answer leaves on its request (addRequest, reconcileCharges); refund() reads it.
const OPENCOINS_UNCONFIRMED = 'The OpenCoins charge could not be confirmed';

const DIRECT_AUDIO_EXT = /\.(mp3|wav|ogg|m4a|aac|flac)(\?.*)?$/i;
const DIRECT_VIDEO_EXT = /\.(mp4|webm|ogv|mov|m4v)(\?.*)?$/i;

// The extraction or download running now for a request: 'extract:<id>' / 'download:<id>' → its promise. A second call
// for the same request (the player polls /stream-url every 1.5 s while it waits) gets the running promise instead of
// starting another yt-dlp chain or whole-file download into the same cache file. Gone once it settles.
const activeJobs = new Map();
function _once(key, start) {
    const running = activeJobs.get(key);
    if (running) return running;
    const job = Promise.resolve().then(start);
    activeJobs.set(key, job);
    const done = () => { if (activeJobs.get(key) === job) activeJobs.delete(key); };
    job.then(done, done);
    return job;
}

/**
 * Fetch YouTube video title via oEmbed API (no auth/cookies required).
 * Returns { title } or null on failure.
 */
function fetchYouTubeOEmbed(videoId) {
    return new Promise((resolve) => {
        const url = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&format=json`;
        const req = https.get(url, { timeout: 6000 }, (res) => {
            if (res.statusCode !== 200) { res.resume(); return resolve(null); }
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                try {
                    const json = JSON.parse(data);
                    resolve({ title: json.title || null });
                } catch { resolve(null); }
            });
        });
        req.on('error', () => resolve(null));
        req.on('timeout', () => { req.destroy(); resolve(null); });
    });
}

// The request stores the label it arrived with, which can now belong to someone else.
// Resolve one batch via immutable Live IDs and unique Network subjects, never by name.
// A guest, tip alias or unlinked account keeps its original text. Only decorate wire copies.
async function attachRequesterNames(rows) {
    const byId = await verifiedNamesByUserId(rows.map(row => row?.user_id));
    for (const row of rows) {
        const person = byId.get(labelUserId(row?.user_id));
        if (!person) continue;
        // Never publish a former name alongside the current label.
        if (row.username?.toLowerCase() !== person.username.toLowerCase()) row.username = person.username;
        row.display_name = person.display_name;
    }
}

class MediaQueue {
    async getSettings(streamerId) {
        return { ...DEFAULTS, ...(await db.upsertMediaRequestSettings(streamerId, {}) || {}) };
    }

    async updateSettings(streamerId, fields) {
        return { ...DEFAULTS, ...(await db.upsertMediaRequestSettings(streamerId, fields) || {}) };
    }

    /**
     * Calculate cost based on settings. Supports flat and per-minute modes.
     */
    calculateCost(settings, durationSeconds) {
        if (settings.cost_mode === 'per_minute' && Number.isFinite(durationSeconds) && durationSeconds > 0) {
            const minutes = Math.ceil(durationSeconds / 60);
            const perMin = Math.max(1, Number(settings.cost_per_minute) || DEFAULTS.cost_per_minute);
            return Math.max(1, minutes * perMin);
        }
        return Math.max(1, Number(settings.request_cost) || DEFAULTS.request_cost);
    }

    /**
     * Why this request cannot be priced, or null if it can.
     *
     * Per-minute pricing needs a duration, and yt-dlp returns none when YouTube blocks the
     * server. Falling back to the flat rate there would charge a number the viewer was
     * never shown, so an unpriceable request is refused outright instead.
     */
    unpriceableReason(settings, durationSeconds) {
        if (this.currencyOf(settings) === 'free') return null;
        if (settings.cost_mode !== 'per_minute') return null;
        if (Number.isFinite(durationSeconds) && durationSeconds > 0) return null;
        return 'This channel charges per minute, and the length of that link could not be read.';
    }

    /** Normalised currency for a channel; defaults to OpenCoins as before. */
    currencyOf(settings) {
        const c = String((settings && settings.currency) || DEFAULTS.currency).toLowerCase();
        return ['free', 'vibes', 'opencoins', 'points'].includes(c) ? c : 'opencoins';
    }

    /** Human label for a currency, used in quotes and error messages. */
    currencyLabel(currency) {
        switch (currency) {
            case 'free': return 'free';
            case 'vibes': return 'Vibes';
            case 'points': return 'channel points';
            default: return 'OpenCoins';
        }
    }

    /**
     * Take `cost` from the viewer in the channel's currency. Throws a message intended to
     * be shown to the viewer verbatim. The viewer was quoted this exact figure by /quote
     * before submitting, so what they agreed to is what gets taken.
     *
     * Every charge is keyed by the media request it pays for (ADR-012 rule 5): OpenCoins and
     * channel points `live:media_req:<request id>`, Vibes on Billing `live:media_charge:<request id>`.
     * Charging the same request again (a retry, the reconciler) replays; it never takes twice.
     * An error with `outcomeUnknown` means the wallet did not answer: it may or may not have landed.
     */
    async charge({ currency, cost, userId, streamerId, streamId, label, requestId }) {
        if (!requestId) throw new Error('charge() needs the media request id (its idempotency key)');
        if (currency === 'points') {
            if (!await db.deductChannelPoints(userId, streamerId, cost, `live:media_req:${requestId}`, label)) {
                const have = await db.getChannelPoints(userId, streamerId);
                throw new Error(`Not enough channel points — this costs ${cost}, you have ${have}.`);
            }
            return;
        }
        if (currency === 'vibes') {
            // Vibes are money (ADR-012): refused while money writes are frozen.
            await require('../monetization/money-authority').assertWritable();
            // A paid interaction through OpenVibe.Billing (the requester's credit → the
            // streamer's payable); the returned charge is linked to the request for refunds.
            const billingActions = require('../monetization/billing-actions');
            try {
                return await billingActions.chargeMedia({ userId, streamerId, streamId, cost, label, requestId });
            } catch (e) {
                const vs = require('../monetization/vibes-scale');
                const costText = vs.text(cost, await vs.current());
                const live = billingActions.toLive(e, { insufficient: `Not enough Vibes — this costs ${costText}.` });
                const err = new Error(live ? live.body.error : (e?.message || `Could not charge ${costText} Vibes.`));
                // Billing never answered: the request row stays ('unknown') for the staff money
                // page, which resolves the billing action keyed live:media_charge:<request id>.
                if (e && e.kind === 'unknown') err.outcomeUnknown = true;
                throw err;
            }
        }
        // opencoins — network wallet
        const wallet = require('../monetization/wallet-client');
        const key = `live:media_req:${requestId}`;
        const noAnswer = (e) => !e || !e.status || e.status >= 500;
        let debited;
        try {
            debited = await wallet.debit(userId, cost, label, key);
        } catch (e) {
            if (e && e.status === 409) throw new Error(`Not enough OpenCoins — this costs ${cost}.`);
            if (!noAnswer(e)) throw e;
            // No answer (unreachable, 5xx): whether it landed is unknown. The same key makes the
            // retry safe, so ask once more; reconcileCharges() settles what is still unknown after.
            try {
                debited = await wallet.debit(userId, cost, label, key);
            } catch (e2) {
                if (e2 && e2.status === 409) throw new Error(`Not enough OpenCoins — this costs ${cost}.`);
                if (!noAnswer(e2)) throw e2;
                const err = new Error('Could not reach the OpenCoins wallet — nothing was queued. If you were charged, it is refunded automatically.');
                err.outcomeUnknown = true;
                throw err;
            }
        }
        if (!debited) throw new Error('OpenCoins wallet unavailable — link your OpenVibe.Network account first.');
    }

    /**
     * Settle requests whose OpenCoins charge never got an answer (charge_state 'unknown', or a
     * 'charging' row left by a crash). The viewer was told it failed, so the request stays failed
     * and the coins must end where they started: charge again with the same key (a replay if the
     * first one landed, a new debit if it did not), then refund it (`live:media_refund:<id>`, also
     * keyed). A 409 on the re-charge means nothing was ever taken: the row keeps charge_state
     * 'never_charged', so a later Refund gives nothing back. Anything still unanswered, or an account with no
     * linked wallet to ask, waits for the next run.
     */
    async reconcileCharges({ olderThanMs = 60_000, limit = 50 } = {}) {
        const cutoff = new Date(Date.now() - olderThanMs).toISOString().replace('T', ' ').slice(0, 19);
        const rows = await db.all(`SELECT * FROM media_requests WHERE charge_state IN ('unknown', 'charging') AND currency = 'opencoins'
                             AND requested_at <= ? ORDER BY id LIMIT ?`, [cutoff, limit]);
        // A Vibes or channel-points charge still 'charging' after ten minutes was cut off (a restart mid-charge): it is
        // marked 'unknown', as when Billing does not answer, so it stops holding its video's place in the queue (0097).
        const stale = new Date(Date.now() - Math.max(olderThanMs, 10 * 60_000)).toISOString().replace('T', ' ').slice(0, 19);
        await db.run(`UPDATE media_requests SET charge_state = 'unknown', last_error = COALESCE(last_error, 'The charge could not be confirmed')
                       WHERE charge_state = 'charging' AND currency <> 'opencoins' AND requested_at <= ?`, [stale]);
        const wallet = require('../monetization/wallet-client');
        let settled = 0;
        for (const r of rows) {
            const label = `Media request: ${r.title || r.input}`;
            try {
                let charged = true;
                try {
                    const out = await wallet.debit(r.user_id, r.cost, label, `live:media_req:${r.id}`);
                    // No wallet to ask (the account was unlinked since the first debit, or the link could not be
                    // read) does not show that nothing was taken: like a refund with no wallet, it waits for the next run.
                    if (!out) throw new Error('the re-charge found no linked OpenCoins wallet');
                } catch (e) {
                    if (e && e.status === 409) charged = false;
                    else throw e;
                }
                if (charged) {
                    // A refund the wallet did not make (the account unlinked meanwhile) waits for the next run.
                    const credited = await wallet.credit(r.user_id, r.cost, `Refund: ${r.title || 'media request'}`, `live:media_refund:${r.id}`);
                    if (!credited) throw new Error('the refund found no linked OpenCoins wallet');
                }
                await db.updateMediaRequest(r.id, { charge_state: charged ? null : 'never_charged', refunded: charged ? 1 : 0, status: 'failed', last_error: r.last_error || OPENCOINS_UNCONFIRMED });
                settled++;
            } catch (e) {
                console.warn(`[MediaQueue] charge of request ${r.id} still unsettled: ${e.message}`);
            }
        }
        return settled;
    }

    /**
     * Add a media request to the queue.
     * Uses yt-dlp for metadata (title, duration, thumbnail) when available.
     * Enforces duration limits and per-minute pricing.
     */
    async addRequest({ streamerId, streamId, userId, username, input, apiToken = false }) {
        const settings = await this.getSettings(streamerId);
        if (!settings.enabled) throw new Error('Media requests are disabled for this channel');

        const trimmed = String(input || '').trim();
        if (!trimmed) throw new Error('Usage: !sr <media url>');

        const normalized = await this.normalizeInput(trimmed, settings);

        // Enforce duration limit
        const maxDuration = Number(settings.max_duration_seconds) || DEFAULTS.max_duration_seconds;
        if (Number.isFinite(normalized.duration_seconds) && normalized.duration_seconds > 0) {
            if (normalized.duration_seconds > maxDuration) {
                const maxMin = Math.floor(maxDuration / 60);
                const vidMin = Math.floor(normalized.duration_seconds / 60);
                const vidSec = normalized.duration_seconds % 60;
                throw new Error(`Too long (${vidMin}m${vidSec}s). Max allowed: ${maxMin}m.`);
            }
        }

        // Live stream check
        if (normalized.isLive && !settings.allow_live) {
            throw new Error('Live stream requests are disabled for this channel');
        }

        const pendingCount = await db.countPendingMediaRequestsForUser(streamerId, userId);
        if (pendingCount >= Number(settings.max_per_user || DEFAULTS.max_per_user)) {
            throw new Error(`You already have ${pendingCount} active request(s) in queue`);
        }

        const duplicate = await db.findActiveMediaRequestByCanonicalUrl(streamerId, normalized.canonical_url);
        if (duplicate) throw new Error('That media is already in the queue');

        // Price it, then charge in whichever currency this channel is configured for.
        const currency = this.currencyOf(settings);
        const unpriceable = this.unpriceableReason(settings, normalized.duration_seconds);
        if (unpriceable) throw new Error(unpriceable);
        // A free channel stores cost 0, so the queue does not display a price nobody paid.
        const cost = currency === 'free' ? 0 : this.calculateCost(settings, normalized.duration_seconds);
        // Vibes and OpenCoins are money: an hbt_ API token (a bot's) never pays them (money-authority TOKEN_REFUSED).
        // Refused before the request row is written, so nothing is charged or queued. Channel points are Live's own count.
        if (apiToken && cost > 0 && (currency === 'vibes' || currency === 'opencoins')) {
            const refused = require('../monetization/money-authority').TOKEN_REFUSED;
            const e = new Error(refused.error);
            e.status = 403;
            e.code = refused.code;
            throw e;
        }

        // A paid request is written first, out of the queue (status 'failed', charge_state
        // 'charging'), so its charge is keyed by its id; it joins the queue once paid. The per-viewer
        // limit is counted again when the row is written, under a lock per channel and viewer, so two
        // requests sent at once cannot both take the last slot.
        const paid = cost > 0;
        const maxPerUser = Number(settings.max_per_user || DEFAULTS.max_per_user);
        const result = await db.admitMediaRequest({
            streamer_id: streamerId,
            stream_id: streamId,
            user_id: userId,
            username,
            input: trimmed,
            canonical_url: normalized.canonical_url,
            embed_url: normalized.embed_url,
            provider: normalized.provider,
            title: normalized.title,
            thumbnail_url: normalized.thumbnail_url,
            duration_seconds: normalized.duration_seconds,
            cost,
            currency,
            queue_position: 0,
            status: paid ? 'failed' : 'pending',
            charge_state: paid ? 'charging' : null,
        }, maxPerUser);
        if (result.full) throw new Error(`You already have ${result.count} active request(s) in queue`);
        // The same video sent twice at once: both passed the check above, the database keeps one. Nothing is charged.
        if (result.duplicate) throw new Error('That media is already in the queue');
        const requestId = result.id;
        let billingCharge = null;
        if (paid) {
            try {
                billingCharge = await this.charge({
                    currency, cost, userId, streamerId, streamId, requestId,
                    label: `Media request: ${normalized.title || trimmed}`,
                });
            } catch (e) {
                if (e && e.outcomeUnknown) {
                    // Kept, out of the queue: reconcileCharges() settles an OpenCoins one (refunding
                    // it if the debit did land); a Vibes-on-Billing one waits for the staff money page.
                    await db.updateMediaRequest(requestId, { charge_state: 'unknown', last_error: `The ${this.currencyLabel(currency)} charge could not be confirmed` });
                } else {
                    // Refused (not enough, unlinked, Billing said no): nothing was taken.
                    await db.removeUnchargedMediaRequest(requestId);
                }
                throw e;
            }
            // Paid: join the queue at the back (computed now, after the await).
            await db.updateMediaRequest(requestId, {
                status: 'pending', charge_state: null,
                queue_position: await db.getMediaRequestMaxQueuePosition(streamerId) + 1,
            });
        }

        // The coin ledger tracks OpenCoins only — booking a Vibes or channel-points charge
        // here would show up as a phantom coin spend in the viewer's history.
        if (cost > 0 && currency === 'opencoins') {
            await db.createCoinTransaction({
                user_id: userId,
                stream_id: streamId,
                amount: -cost,
                type: 'redeem',
                message: `Media request: ${normalized.title}`,
            });
        }

        const request = await db.getMediaRequestById(requestId);
        if (billingCharge && billingCharge.actionId) await require('../monetization/billing-actions').linkMediaCharge(billingCharge.actionId, request.id);
        this.broadcastQueueUpdate(streamerId);

        // Kick off background stream URL extraction for the new request
        this.extractStreamUrlForRequest(request.id).catch(() => {});

        return request;
    }

    /**
     * Is this extraction error permanent, or worth retrying later?
     *
     * A viewer who pays for a video that can never play should get their money back in
     * seconds, not have it sit `pending` at the top of the queue until the streamer
     * happens to open the player and try it. But a transient network blip must NOT burn
     * the request, so only unambiguously permanent failures refund here.
     */
    _isTerminalExtractionError(message) {
        const m = String(message || '').toLowerCase();
        return [
            "sign in to confirm you're not a bot",
            'sign in to confirm you’re not a bot',
            'video unavailable',
            'private video',
            'members-only',
            'age-restricted',
            'confirm your age',
            'removed by the uploader',
            'account associated with this video has been terminated',
            'this video is not available',
            'yt-dlp is not available',
            'unsupported url',
        ].some((needle) => m.includes(needle));
    }

    /**
     * Mark a request dead and refund it when the failure is permanent. Returns true if
     * the request was failed.
     */
    async _failIfTerminal(requestId, message) {
        if (!this._isTerminalExtractionError(message)) return false;
        const request = await db.getMediaRequestById(requestId);
        // Only refund something still queued — a played item keeps its charge.
        if (!request || (request.status !== 'pending' && request.status !== 'playing')) return false;
        console.warn(`[MediaQueue] Request ${requestId} cannot play, refunding: ${message}`);
        await this.failRequest(requestId, this._viewerFacingError(message));
        return true;
    }

    /** Turn a yt-dlp wall of text into one line a viewer can act on. failRequest adds "Refunded." once the money is back. */
    _viewerFacingError(message) {
        const m = String(message || '').toLowerCase();
        if (m.includes('yt-dlp is not available')) return 'The server cannot play media right now.';
        if (m.includes('bot')) return 'YouTube blocked this video on the server (sign-in check).';
        if (m.includes('private')) return 'That video is private.';
        if (m.includes('members-only')) return 'That video is members-only.';
        if (m.includes('age')) return 'That video is age-restricted.';
        if (m.includes('unavailable') || m.includes('not available')) return 'That video is unavailable.';
        return 'That media could not be played.';
    }

    /**
     * Extract a direct stream URL for a pending/playing request (background).
     * Updates the DB row when done. One run per request at a time: a call while one runs gets that run's promise.
     */
    extractStreamUrlForRequest(requestId) {
        return _once(`extract:${Number(requestId)}`, () => this._extractStreamUrl(requestId));
    }

    async _extractStreamUrl(requestId) {
        const request = await db.getMediaRequestById(requestId);
        if (!request) return null;
        if (request.stream_url && request.download_status === 'ready') return request;
        const settings = await this.getSettings(request.streamer_id);
        if (request.provider === 'audio' || request.provider === 'video') {
            // Direct media — the canonical_url IS the stream URL
            await db.updateMediaRequest(requestId, {
                stream_url: request.canonical_url,
                download_status: 'ready',
            });
            return await db.getMediaRequestById(requestId);
        }

        if (!downloader.isAvailable()) {
            await db.updateMediaRequest(requestId, {
                stream_url: null,
                download_status: 'failed',
                last_error: 'yt-dlp is not available on the server',
            });
            await this._failIfTerminal(requestId, 'yt-dlp is not available on the server');
            return await db.getMediaRequestById(requestId);
        }

        const forceServerDownload = settings.download_mode === 'download';

        if (forceServerDownload) {
            return this.downloadFileForRequest(requestId);
        }

        try {
            await db.updateMediaRequest(requestId, { download_status: 'extracting' });
            this.broadcastQueueUpdate(request.streamer_id);

            const extracted = await downloader.extractStreamUrl(request.canonical_url);
            const resolvedUrl = extracted?.streamUrl || null;
            await db.updateMediaRequest(requestId, {
                stream_url: resolvedUrl,
                embed_url: null,
                download_status: resolvedUrl ? 'ready' : 'failed',
                last_error: null,
            });
            this.broadcastQueueUpdate(request.streamer_id);
            return await db.getMediaRequestById(requestId);
        } catch (err) {
            console.warn(`[MediaQueue] Stream URL extraction failed for request ${requestId}:`, err.message);
            try {
                return await this.downloadFileForRequest(requestId);
            } catch (downloadErr) {
                const combined = `Extraction failed: ${err.message}. Download fallback failed: ${downloadErr.message}`;
                await db.updateMediaRequest(requestId, {
                    stream_url: null,
                    embed_url: null,
                    download_status: 'failed',
                    last_error: combined,
                });
                // Refunds immediately when the video can never play, rather than leaving a
                // paid-for item stuck at the top of the queue.
                if (!(await this._failIfTerminal(requestId, combined))) this.broadcastQueueUpdate(request.streamer_id);
                return await db.getMediaRequestById(requestId);
            }
        }
    }

    /**
     * Download media file to disk for a request (when stream mode won't work). One download per request at a time.
     */
    downloadFileForRequest(requestId) {
        return _once(`download:${Number(requestId)}`, () => this._downloadFile(requestId));
    }

    async _downloadFile(requestId) {
        const request = await db.getMediaRequestById(requestId);
        if (!request) return null;
        if (request.file_path && request.download_status === 'ready') return request;
        if (!downloader.isAvailable()) throw new Error('Download not available');

        try {
            await db.updateMediaRequest(requestId, { download_status: 'downloading' });
            this.broadcastQueueUpdate(request.streamer_id);

            const maxDuration = Number(request.duration_seconds) || 600;
            const { filePath } = await downloader.downloadToFile(request.canonical_url, maxDuration);
            const servePath = `/media/cache/${require('path').basename(filePath)}`;

            await db.updateMediaRequest(requestId, {
                file_path: servePath,
                stream_url: servePath,
                download_status: 'ready',
            });
            this.broadcastQueueUpdate(request.streamer_id);
            return await db.getMediaRequestById(requestId);
        } catch (err) {
            console.warn(`[MediaQueue] Download failed for request ${requestId}:`, err.message);
            await db.updateMediaRequest(requestId, {
                download_status: 'failed',
                last_error: `Download failed: ${err.message}`,
            });
            this.broadcastQueueUpdate(request.streamer_id);
            throw err;
        }
    }

    async startNext(streamerId) {
        // The check and the start are one locked step (db.claimNextMediaRequest): of two starts at once, one starts a
        // request and the other answers with that same request, so the channel never has two playing.
        const { request, started } = await db.claimNextMediaRequest(streamerId);
        if (!started) return request;

        // Ensure stream URL is extracted before playing
        if (!request.stream_url || request.download_status !== 'ready') {
            this.extractStreamUrlForRequest(request.id).catch(() => {});
        }

        // Pre-extract next-in-queue for seamless advance
        const nextUp = await db.getNextPendingMediaRequest(streamerId);
        if (nextUp) this.extractStreamUrlForRequest(nextUp.id).catch(() => {});

        this.broadcastQueueUpdate(streamerId);
        this.broadcastNowPlaying(streamerId, request);
        return request;
    }

    async finishCurrent(streamerId, status = 'played') {
        const active = await db.getActiveMediaRequestByStreamer(streamerId);
        if (!active) return null;

        // Only while it still plays: a skip or a second advance that ended it meanwhile keeps its label and end time.
        const ended = await db.finishPlayingMediaRequest(active.id, status, new Date().toISOString());
        if (!ended) return null;
        await db.renormalizePendingMediaRequestPositions(streamerId);
        this.broadcastQueueUpdate(streamerId);
        return ended;
    }

    async advance(streamerId) {
        await this.finishCurrent(streamerId, 'played');
        return await this.startNext(streamerId);
    }

    async skip(streamerId, requestId) {
        // Only a queued or playing request leaves the queue, decided in the write itself. One that already ended keeps
        // its status and end time, also when another skip or an advance ended it between our read and our write.
        const ended = await db.endOpenMediaRequest(streamerId, requestId, new Date().toISOString());
        if (!ended) {
            const request = await db.getMediaRequestByStreamerAndId(streamerId, requestId);
            if (!request) throw new Error('Request not found');
            return request;
        }
        await db.renormalizePendingMediaRequestPositions(streamerId);
        this.broadcastQueueUpdate(streamerId);
        return ended;
    }

    /**
     * Refund coins for a failed or skipped request.
     * Returns the refunded amount, or 0 if already refunded or nothing was taken for it.
     */
    async refund(requestId) {
        const request = await db.getMediaRequestById(requestId);
        if (!request) throw new Error('Request not found');
        if (request.refunded) return 0;

        const amount = request.cost || 0;
        const currency = this.currencyOf({ currency: request.currency });
        if (amount <= 0 || request.currency === 'free') return 0;
        // Only a charge that is known to have landed is given back. Vibes: Billing's charge on record decides
        // (billing-actions.refundMedia). Channel points: the keyed spend in the points log. OpenCoins: a charge
        // still running or unanswered ('charging', 'unknown') is reconcileCharges()'s to settle, and one it found
        // never taken ('never_charged') has nothing to give back.
        if (currency === 'points') {
            // A request with no charge_state was paid: since the keyed log (09-23) only a spend on record clears it,
            // and before it the row was written after the spend, with no log row. A charge_state needs the log row.
            if (request.charge_state && !await db.get('SELECT 1 AS taken FROM channel_points_log WHERE idempotency_key = ?', [`live:media_req:${request.id}`])) return 0;
        } else if (currency === 'opencoins') {
            if (request.charge_state) return 0;
            // A release before 'never_charged' settled such a charge as charge_state NULL, refunded 0, with the error
            // addRequest and the reconciler write: that request never joined the queue, and nothing was taken for it.
            if (request.status === 'failed' && request.last_error === OPENCOINS_UNCONFIRMED) return 0;
        }

        // Give back what was actually taken. `currency` is the one recorded on the request
        // at charge time, not the channel's current setting.
        const label = `Refund: ${request.title || 'media request'}`;
        try {
            if (currency === 'points') {
                await db.addChannelPoints(request.user_id, request.streamer_id, amount, `live:media_refund:${request.id}`, label);
            } else if (currency === 'vibes') {
                const money = require('../monetization/money-authority');
                if (await money.writeRefusal()) {
                    // Frozen (or misconfigured): not refunded now and NOT marked refunded, so the
                    // streamer's refund button works again once money writes are back.
                    console.warn(`[MediaQueue] refund of request ${request.id} deferred: money writes are frozen`);
                    return 0;
                }
                // Billing reverses the charge linked to the request (and only while the streamer still holds it).
                return require('../monetization/billing-actions').refundMedia(request).then(async (n) => {
                    if (n > 0) await db.updateMediaRequest(requestId, { refunded: 1 });
                    return n;
                });
            } else {
                // Keyed by the request id, so a retry after a failed or lost answer credits once.
                // No answer, a refusal or an unlinked account (null) is not a refund: the row stays
                // unrefunded and the streamer's Refund works again once the wallet answers.
                const credited = await require('../monetization/wallet-client')
                    .credit(request.user_id, amount, label, `live:media_refund:${request.id}`);
                if (!credited) {
                    console.warn(`[MediaQueue] refund of request ${request.id} not made: no linked OpenCoins wallet`);
                    return 0;
                }
            }
        } catch (e) {
            console.warn('[MediaQueue] refund failed:', e.message);
            return 0;
        }
        // Two refunds at once both credit the one key (one effect); only the one that marks the row reports the amount.
        const marked = await db.run('UPDATE media_requests SET refunded = 1 WHERE id = ? AND COALESCE(refunded, 0) = 0', [requestId]);
        return marked && Number(marked.changes) === 1 ? amount : 0;
    }

    /**
     * Mark a request as failed and auto-refund the user. Its error text says "Refunded." only when the money is back:
     * this refund gave something back, or an earlier one already had. A refund that did not happen (wallet down,
     * money writes frozen, nothing was paid) leaves the text without it, and the streamer's Refund still open.
     */
    async failRequest(requestId, errorMessage) {
        const request = await db.getMediaRequestById(requestId);
        if (!request) return null;

        // The caller's text never decides it: a "Refunded." it carries is dropped and added back only after a refund.
        const text = withoutRefundedSuffix(errorMessage);
        // Only while it is still queued or playing, decided in the write: a late report for a request that already
        // played, was skipped or was removed keeps its status, and is not refunded.
        const failed = await db.failOpenMediaRequest(requestId, text, new Date().toISOString());
        if (!failed) return await db.getMediaRequestById(requestId);

        // Auto-refund on failure, waited for (OpenVibe.Billing or the wallet answers first).
        const refunded = await Promise.resolve(this.refund(requestId)).catch((e) => {
            console.warn('[MediaQueue] refund failed:', e.message);
            return 0;
        });
        if (Number(refunded) > 0 || Number(failed.refunded) === 1) {
            await db.updateMediaRequest(requestId, { last_error: `${text} Refunded.` });
        }

        await db.renormalizePendingMediaRequestPositions(request.streamer_id);
        this.broadcastQueueUpdate(request.streamer_id);
        return await db.getMediaRequestById(requestId);
    }

    /**
     * Save playback position for the currently playing request.
     * Called periodically by the media player client.
     */
    async savePlaybackPosition(requestId, positionSeconds) {
        const pos = Number(positionSeconds);
        if (!Number.isFinite(pos) || pos < 0) return;
        await db.updateMediaRequest(requestId, { playback_position: pos });
    }

    /**
     * Get playback position for a request (for resume on reload/restart).
     */
    async getPlaybackPosition(requestId) {
        const request = await db.getMediaRequestById(requestId);
        return request?.playback_position || 0;
    }

    async move(streamerId, requestId, direction) {
        const pending = await db.getPendingMediaRequestsByStreamer(streamerId, 100);
        const index = pending.findIndex(item => item.id === requestId);
        if (index === -1) throw new Error('Pending request not found');

        const swapIndex = direction === 'up' ? index - 1 : index + 1;
        if (swapIndex < 0 || swapIndex >= pending.length) return pending[index];

        const current = pending[index];
        const other = pending[swapIndex];
        await db.updateMediaRequest(current.id, { queue_position: other.queue_position });
        await db.updateMediaRequest(other.id, { queue_position: current.queue_position });
        await db.renormalizePendingMediaRequestPositions(streamerId);
        this.broadcastQueueUpdate(streamerId);
        return await db.getMediaRequestById(current.id);
    }

    async getState(streamerId) {
        // This state is public (GET /api/media/channel/:username) and broadcast to every viewer in
        // chat. Server file paths and raw yt-dlp errors are not viewer information; nothing renders them.
        const publicRow = publicMediaRequest;
        const state = {
            settings: await this.getSettings(streamerId),
            now_playing: publicRow(await db.getActiveMediaRequestByStreamer(streamerId)),
            queue: (await db.getPendingMediaRequestsByStreamer(streamerId, 50) || []).map(publicRow),
            history: (await db.getRecentMediaRequestsByStreamer(streamerId, 20) || []).map(publicRow),
        };
        await attachRequesterNames([state.now_playing, ...state.queue, ...state.history]);
        return state;
    }

    /**
     * Normalize user input into a canonical media request.
     * Uses yt-dlp for metadata when available (title, duration, thumbnail).
     */
    async normalizeInput(rawInput, settings) {
        let url;
        try {
            url = new URL(rawInput);
        } catch {
            throw new Error('Only direct media URLs are supported right now');
        }
        // new URL() happily parses file:, gopher: and anything else with a scheme. Everything
        // downstream either fetches this or hands it to a viewer's browser to play.
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            throw new Error('Only http and https links are supported');
        }

        const hostname = url.hostname.replace(/^www\./i, '').toLowerCase();
        const href = url.toString();

        // ── YouTube ──
        const ytId = this.extractYouTubeId(url);
        if (ytId) {
            if (!settings.allow_youtube) throw new Error('YouTube requests are disabled for this channel');
            const canonical = `https://www.youtube.com/watch?v=${ytId}`;

            // Use yt-dlp for accurate metadata (duration, title, thumbnail)
            let ytdlpError = null;
            if (downloader.isAvailable()) {
                try {
                    const info = await downloader.getInfo(canonical);
                    return {
                        canonical_url: canonical,
                        embed_url: null,
                        provider: 'youtube',
                        title: info.title || `YouTube video ${ytId}`,
                        thumbnail_url: info.thumbnail || `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`,
                        duration_seconds: info.duration || null,
                        isLive: info.isLive || false,
                    };
                } catch (err) {
                    ytdlpError = err.message;
                    console.warn(`[MediaQueue] YouTube metadata probe failed for ${canonical}:`, err.message);
                }
            }

            // Fallback: try YouTube oEmbed API for at least the title (no auth needed)
            let oembedTitle = null;
            try {
                const oembed = await fetchYouTubeOEmbed(ytId);
                if (oembed?.title) oembedTitle = oembed.title;
            } catch {}

            return {
                canonical_url: canonical,
                embed_url: null,
                provider: 'youtube',
                title: oembedTitle || `YouTube video ${ytId}`,
                thumbnail_url: `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`,
                duration_seconds: null,
                isLive: false,
                _ytdlpError: ytdlpError,  // carried for diagnostics
            };
        }

        // ── Vimeo ──
        const vimeoMatch = hostname === 'vimeo.com' || hostname === 'player.vimeo.com'
            ? url.pathname.match(/\/(?:video\/)?(\d+)/)
            : null;
        if (vimeoMatch) {
            if (!settings.allow_vimeo) throw new Error('Vimeo requests are disabled for this channel');
            const videoId = vimeoMatch[1];
            const canonical = `https://vimeo.com/${videoId}`;

            if (downloader.isAvailable()) {
                try {
                    const info = await downloader.getInfo(canonical);
                    return {
                        canonical_url: canonical,
                        embed_url: null,
                        provider: 'vimeo',
                        title: info.title || `Vimeo video ${videoId}`,
                        thumbnail_url: info.thumbnail || null,
                        duration_seconds: info.duration || null,
                        isLive: info.isLive || false,
                    };
                } catch (err) {
                    console.warn(`[MediaQueue] Vimeo metadata probe failed for ${canonical}:`, err.message);
                }
            }

            return {
                canonical_url: canonical,
                embed_url: null,
                provider: 'vimeo',
                title: `Vimeo video ${videoId}`,
                thumbnail_url: null,
                duration_seconds: null,
                isLive: false,
            };
        }

        // ── Direct audio ──
        if (DIRECT_AUDIO_EXT.test(href)) {
            if (!settings.allow_direct_media) throw new Error('Direct media requests are disabled for this channel');
            return {
                canonical_url: href,
                embed_url: null,
                provider: 'audio',
                title: this.filenameTitle(url.pathname),
                thumbnail_url: null,
                duration_seconds: null,
                isLive: false,
            };
        }

        // ── Direct video ──
        if (DIRECT_VIDEO_EXT.test(href)) {
            if (!settings.allow_direct_media) throw new Error('Direct media requests are disabled for this channel');
            return {
                canonical_url: href,
                embed_url: null,
                provider: 'video',
                title: this.filenameTitle(url.pathname),
                thumbnail_url: null,
                duration_seconds: null,
                isLive: false,
            };
        }

        // ── Generic yt-dlp support (SoundCloud, Twitch clips, etc.) ──
        // This is the only branch that sends a request to a host the caller chose, so it is the
        // one that has to be checked. YouTube and Vimeo above probe canonical URLs we built.
        // A probe that failed for a reason that may clear (a timeout, the site answering 5xx) is marked transient, so a
        // caller that already holds a payment (a tip's media request) can retry instead of refusing for good. The
        // message is the same either way: a viewer typing !sr sees what they saw before.
        let probeError = null;
        let canonicalError = null;
        if (downloader.isAvailable()) {
            try {
                await assertFetchableUrl(url);
            } catch (err) {
                throw Object.assign(new Error(err.message || 'That link cannot be looked up'), err.transient ? { transient: true } : {});
            }
            try {
                // Make sure the egress proxy is up before yt-dlp's first request goes out.
                let info;
                try { await downloader.ready(); info = await downloader.getInfo(href); } catch (err) { probeError = err; throw err; }
                // yt-dlp reports the page's own canonical URL, which is fetched again later
                // (stream-url extraction, downloads). Hold it to the same rule as the input, and a lookup of
                // it that may clear (a resolver timeout) is transient like the input's own.
                if (info.url && info.url !== href) {
                    try { await assertFetchableUrl(new URL(info.url)); } catch (err) { canonicalError = err; throw err; }
                }
                return {
                    canonical_url: info.url || href,
                    embed_url: null,
                    provider: 'video',
                    title: info.title || this.filenameTitle(url.pathname),
                    thumbnail_url: info.thumbnail || null,
                    duration_seconds: info.duration || null,
                    isLive: info.isLive || false,
                };
            } catch {
                // Not recognized by yt-dlp either
            }
        }

        const unsupported = new Error('Unsupported media URL. Supported: YouTube, Vimeo, direct audio/video files');
        if (canonicalError ? canonicalError.transient : (probeError && !this._isTerminalExtractionError(probeError.message))) unsupported.transient = true;
        throw unsupported;
    }

    extractYouTubeId(url) {
        const hostname = url.hostname.replace(/^www\./i, '').toLowerCase();
        if (hostname === 'youtu.be') {
            const id = url.pathname.slice(1).split('/')[0];
            return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
        }
        if (hostname === 'youtube.com' || hostname.endsWith('.youtube.com')) {
            if (url.pathname === '/watch') {
                const id = url.searchParams.get('v');
                return /^[A-Za-z0-9_-]{11}$/.test(id || '') ? id : null;
            }
            const match = url.pathname.match(/\/(embed|shorts)\/([A-Za-z0-9_-]{11})/);
            return match ? match[2] : null;
        }
        return null;
    }

    filenameTitle(pathname) {
        const last = decodeURIComponent((pathname || '').split('/').pop() || 'Media request');
        return last.replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' ').trim() || 'Media request';
    }

    async broadcastNowPlaying(streamerId, request) {
        try {
            // Every viewer in chat gets this frame: the same public shape as getState.
            const nowPlaying = publicMediaRequest(request);
            await attachRequesterNames([nowPlaying]);
            await this.broadcast(streamerId, {
                type: 'media_now_playing',
                request: nowPlaying,
                timestamp: new Date().toISOString(),
            });
        } catch { /* optional */ }
    }

    async broadcastQueueUpdate(streamerId) {
        try {
            await this.broadcast(streamerId, {
                type: 'media_queue_update',
                state: await this.getState(streamerId),
                timestamp: new Date().toISOString(),
            });
        } catch { /* optional */ }
    }

    async broadcast(streamerId, payload) {
        try {
            const delivery = require('../chat/chat-delivery');
            // Chat's ingress fans a media frame out to the owner's live streams itself.
            await delivery.event({ kind: 'owner-streams', id: streamerId }, payload);
        } catch {
            // optional
        }
    }
}

module.exports = new MediaQueue();
