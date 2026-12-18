'use strict';

/**
 * One native inbound RTP trace per mediasoup Producer. The worker has a single trace configuration, so each
 * subscriber must release only its own listener, not disable traces another subscriber still needs.
 */
const traces = new WeakMap();
const idle = () => {};

function actualPayload(producer, event) {
    if (event?.type !== 'rtp' || event.direction !== 'in') return false;
    const packet = event.info?.rtpPacket;
    const bytes = Number(packet?.payloadSize);
    if (!Number.isFinite(bytes) || bytes <= 0) return false;
    // An unnegotiated PT 127 is conventionally WebRTC probation. A negotiated media codec at 127 is valid.
    return packet.payloadType !== 127 || !!producer.rtpParameters?.codecs?.some((codec) =>
        codec.payloadType === 127 && !/\/(rtx|ulpfec|flexfec[^/]*)$/i.test(codec.mimeType));
}

function createTrace(producer) {
    const listeners = new Set();
    let applied = false;
    let busy = false;
    let stopped = false;
    const onTrace = (event) => {
        if (!actualPayload(producer, event)) return;
        for (const sub of [...listeners]) {
            if (!listeners.has(sub)) continue;
            try { sub.onPayload(event); } catch { /* one observer must not interrupt the others */ }
        }
    };
    const stop = () => {
        if (stopped) return;
        stopped = true;
        traces.delete(producer);
        producer.off?.('trace', onTrace);
        producer.off?.('transportclose', stop);
        producer.observer?.off?.('close', stop);
        const abandoned = [...listeners];
        listeners.clear();
        for (const sub of abandoned) {
            try { sub.onStop?.(); } catch { /* cleanup of other subscribers still runs */ }
        }
    };
    const sync = () => {
        if (stopped || busy) return;
        if (producer.closed) { stop(); return; }
        const wanted = listeners.size > 0;
        if (applied === wanted) {
            if (!wanted) stop();
            return;
        }
        // Native changes have to serialize. A new subscriber arriving while an older disable is in flight must be
        // enabled *after* that disable, and a release cannot disable while another owner's listener is present.
        busy = true;
        let operation;
        try { operation = producer.enableTraceEvent(wanted ? ['rtp'] : []); }
        catch (err) { operation = Promise.reject(err); }
        Promise.resolve(operation).then(() => { applied = wanted; }, () => {
            if (wanted) stop();
            else applied = false; // a later subscriber may safely request enable again
        }).then(() => {
            busy = false;
            sync();
        });
    };
    producer.on('trace', onTrace);
    producer.once?.('transportclose', stop);
    producer.observer?.once?.('close', stop);
    return {
        add(sub) {
            listeners.add(sub);
            sync();
            return () => {
                if (!listeners.delete(sub) || listeners.size) return;
                // Coalesce a same-turn handoff without turning off native tracing between the two owners.
                queueMicrotask(sync);
            };
        },
    };
}

/** Unsubscribe only this observation; onStop is called if the producer closes or cannot enable native traces. */
function subscribeInboundMediaPayload(producer, onPayload, { onStop } = {}) {
    if (!producer || producer.closed || typeof producer.on !== 'function' ||
        typeof producer.enableTraceEvent !== 'function' || typeof onPayload !== 'function') return idle;
    let trace = traces.get(producer);
    if (!trace) {
        trace = createTrace(producer);
        traces.set(producer, trace);
    }
    return trace.add({ onPayload, onStop });
}

module.exports = { subscribeInboundMediaPayload };
