'use strict';
/**
 * What runs beside a stream that an encoder started by itself (OBS over RTMP): the chats of the person's other
 * platforms (integrations/chat-relay-service.js) and their AI bots. They end when the encoder stops, so they start when
 * it does (2027-01-01: they ended, and nothing had started them: an OBS stream showed no Twitch or Kick chat until a
 * setting was saved or the server restarted). The studio and WHIP start theirs themselves (streaming/routes.js,
 * whip-handler.js). Starting twice is nothing: each keeps one reader a stream.
 */
const db = require('../db/database');
const services = { chat: () => require('../integrations/chat-relay-service'), bots: () => require('../integrations/ai-chatbot-service') };

async function start(streamId) {
    const stream = await db.getStreamById(Number(streamId));
    if (!stream || !stream.is_live) return false;
    await Promise.all([
        Promise.resolve().then(() => services.chat().startForStream(stream)).catch((err) => console.warn(`[ChatRelay] not started for stream ${streamId}: ${err.message}`)),
        Promise.resolve().then(() => services.bots().startForStream(stream)).catch((err) => console.warn(`[AI-Bots] not started for stream ${streamId}: ${err.message}`)),
    ]);
    return true;
}

function stop(streamId) {
    try { services.chat().stopForStream(streamId); } catch { /* non-critical */ }
    try { services.bots().stopForStream(streamId); } catch { /* non-critical */ }
}

module.exports = { start, stop, services };
