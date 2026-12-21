'use strict';

const { randomUUID } = require('node:crypto');
const WebSocket = require('ws');

const OCR_SUBPROTOCOL = 'openvibe.ocr.ephemeral.v1';
const OCR_PATH = '/api/v1/ocr/ephemeral';
const OCR_AUDIENCE = 'openvibe.vision';
const OCR_SCOPE = 'vision.text.read';
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_RESULT_BYTES = 1024 * 1024;
const IMG_DATA = /^data:image\/(?:jpeg|png);base64,((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/i;
let authClient = null;
let authConfig = null;

function endpoint(value) {
    const source = value ?? process.env.LIVE_EPHEMERAL_OCR_URL ?? process.env.VISION_URL ?? process.env.OV_VISION_URL;
    try {
        const url = new URL(source);
        if (!['wss:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
            || !['/', OCR_PATH].includes(url.pathname)) return null;
        url.protocol = 'wss:';
        url.pathname = OCR_PATH;
        return url.href;
    } catch { return null; }
}

function serviceConfig() {
    return {
        network: String(process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/+$/, ''),
        clientId: process.env.OV_OAUTH_CLIENT_ID || 'live',
        clientSecret: process.env.OV_OAUTH_CLIENT_SECRET || '',
    };
}

function serviceAuthHeaders() {
    const config = serviceConfig();
    if (!config.clientSecret) return null;
    if (!authConfig || Object.keys(config).some(key => config[key] !== authConfig[key])) {
        const { createServiceTokenClient } = require('openvibe-sdk/auth');
        authClient = createServiceTokenClient({
            tokenUrl: `${config.network}/oauth/token`,
            clientId: config.clientId,
            clientSecret: config.clientSecret,
            audience: OCR_AUDIENCE,
            scope: OCR_SCOPE,
        });
        authConfig = config;
    }
    return authClient.authHeaders();
}

function stopPromise(signal) {
    return new Promise(resolve => {
        if (signal.aborted) resolve(null);
        else signal.addEventListener('abort', () => resolve(null), { once: true });
    });
}

function objectWithKeys(value, keys) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}

function frameBytes(image, cap) {
    if (Buffer.isBuffer(image) || image instanceof Uint8Array) {
        return image.byteLength > 0 && image.byteLength <= cap ? Buffer.from(image) : null;
    }
    if (typeof image !== 'string' || image.length > 30 + Math.ceil(cap / 3) * 4) return null;
    const data = IMG_DATA.exec(image)?.[1];
    if (!data) return null;
    const bytes = Buffer.from(data, 'base64');
    return bytes.length > 0 && bytes.length <= cap && bytes.toString('base64') === data ? bytes : null;
}

/**
 * One readiness decision authorizes one bounded image on that same TLS connection. There is
 * no bearer, readiness, socket or endpoint retry that can redirect the image to a different server.
 * `open` gives the already-ready socket to the authority gate; a caller must close even when no
 * image is captured. The optional other adapters are only in-process seams for inert tests.
 */
function createOnscreenOcr({
    visionUrl = null, authHeaders = null, openSocket = (url, protocol, options) => new WebSocket(url, protocol, options),
    timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
    const url = endpoint(visionUrl);
    const headersFor = authHeaders || serviceAuthHeaders;
    const timeout = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    const enabled = () => Boolean(url && !require('../../drill').enabled && (authHeaders || serviceConfig().clientSecret));

    async function open({ signal: parent } = {}) {
        if (!enabled() || parent?.aborted) return null;
        const budget = AbortSignal.timeout(timeout);
        const connection = new AbortController();
        const signal = AbortSignal.any(parent ? [parent, budget, connection.signal] : [budget, connection.signal]);
        const stopped = stopPromise(signal);
        const auth = await Promise.race([Promise.resolve().then(headersFor).catch(() => null), stopped]);
        const authorization = auth && (auth.Authorization || auth.authorization);
        if (signal.aborted || typeof authorization !== 'string' || !/^Bearer [^\s]+$/.test(authorization)) return null;
        const nonce = randomUUID();
        return new Promise(resolveOpen => {
            let socket;
            let phase = 'opening';
            let finishRead = null;
            let maxBytes = 0;

            function close() {
                const previous = phase;
                if (previous === 'closed') return;
                phase = 'closed';
                signal.removeEventListener('abort', close);
                connection.abort();
                try { if (socket) socket.terminate(); } catch { /* already closed */ }
                if (previous === 'opening' || previous === 'prepare') resolveOpen(null);
                if (finishRead) finishRead(null);
            }

            try {
                socket = openSocket(url, OCR_SUBPROTOCOL, {
                    headers: { Authorization: authorization },
                    followRedirects: false,
                    perMessageDeflate: false,
                    handshakeTimeout: timeout,
                    maxPayload: MAX_RESULT_BYTES,
                });
            } catch { close(); return; }

            socket.on('error', close);
            socket.on('close', close);
            signal.addEventListener('abort', close, { once: true });
            if (signal.aborted) { close(); return; }

            socket.once('open', () => {
                if (phase !== 'opening' || signal.aborted || socket.protocol !== OCR_SUBPROTOCOL) return close();
                phase = 'prepare';
                try {
                    socket.send(JSON.stringify({ type: 'prepare', version: 1, nonce }), { binary: false }, err => { if (err) close(); });
                } catch { close(); }
            });

            socket.on('message', (message, binary) => {
                if (binary || signal.aborted) return close();
                let reply;
                try { reply = JSON.parse(message.toString('utf8')); } catch { close(); return; }
                if (reply?.version !== 1 || reply?.nonce !== nonce) return close();
                if (phase === 'prepare') {
                    if (!objectWithKeys(reply, ['type', 'version', 'nonce', 'retention', 'max_frame_bytes'])
                        || reply.type !== 'ready' || !objectWithKeys(reply.retention, ['kind', 'days'])
                        || reply.retention.kind !== 'none' || reply.retention.days !== 0
                        || !Number.isSafeInteger(reply.max_frame_bytes) || reply.max_frame_bytes < 1) return close();
                    maxBytes = Math.min(MAX_FRAME_BYTES, reply.max_frame_bytes);
                    phase = 'ready';
                    resolveOpen({ close, sendFrame, signal });
                    return;
                }
                if (phase !== 'reading' || !objectWithKeys(reply, ['type', 'version', 'nonce', 'ocr'])
                    || reply.type !== 'result' || !reply.ocr || typeof reply.ocr !== 'object' || Array.isArray(reply.ocr)
                    || reply.ocr.id !== null || reply.ocr.retained !== false || reply.ocr.engine !== 'local'
                    || reply.ocr.cost_usd !== 0) return close();
                const deliver = finishRead;
                finishRead = null;
                close();
                deliver(reply.ocr);
            });

            async function sendFrame(image, { stillEligible } = {}) {
                if (phase !== 'ready' || signal.aborted || typeof stillEligible !== 'function') { close(); return null; }
                const bytes = frameBytes(image, maxBytes);
                if (!bytes) { close(); return null; }
                phase = 'checking';
                const fresh = await Promise.race([Promise.resolve().then(() => stillEligible(signal)).catch(() => false), stopped]);
                if (phase !== 'checking' || signal.aborted || fresh !== true || socket.readyState !== WebSocket.OPEN) {
                    close();
                    return null;
                }
                phase = 'reading';
                return new Promise(resolveRead => {
                    finishRead = resolveRead;
                    try { socket.send(bytes, { binary: true }, err => { if (err) close(); }); }
                    catch { close(); }
                });
            }
        });
    }

    return { enabled, open };
}

module.exports = { OCR_SUBPROTOCOL, OCR_PATH, OCR_AUDIENCE, OCR_SCOPE, createOnscreenOcr };
