'use strict';

function viewerCount(value) {
    if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function timestamp(value) {
    if (value == null || (typeof value !== 'string' && typeof value !== 'number' && !(value instanceof Date))) return NaN;
    const start = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value)
        ? `${value.replace(' ', 'T')}Z` : value;
    return new Date(start).getTime();
}

function isCurrent(measurement, stream, maxAge) {
    if (!measurement || Number(measurement.streamId) !== Number(stream.id)) return false;
    const startedAt = timestamp(stream.started_at);
    const now = Date.now();
    return measurement.sampledAt >= startedAt && measurement.sampledAt <= now
        && now - measurement.sampledAt <= maxAge;
}

function latestMeasurement(previous, next) {
    if (!next || next.streamId == null) return previous;
    if (!previous || Number(next.streamId) > Number(previous.streamId)) return next;
    if (Number(next.streamId) === Number(previous.streamId) && next.sampledAt >= previous.sampledAt) return next;
    return previous;
}

module.exports = { timestamp, viewerCount, isCurrent, latestMeasurement };
