'use strict';
/*
 * Preloaded into the media plane by test/media-plane-restream.test.js (node -r): a plane without mediasoup's worker
 * binary. Its restreams' FFmpeg needs none, so that test runs on a machine with ffmpeg and no mediasoup build.
 */
const EventEmitter = require('events');

require('mediasoup').createWorker = async () => Object.assign(new EventEmitter(), { pid: process.pid, close() {} });
