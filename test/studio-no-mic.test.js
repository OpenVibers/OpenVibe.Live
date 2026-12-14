'use strict';
// The studio tells the truth about the microphone (11-29, the owner live from his phone: "I can't hear TTS, and they
// can't hear me on RobotStreamer"). His "irl" slot was "Camera Only": the phone captured no audio track, Live, its
// restreams and RobotStreamer carried no sound, chat's TTS (which plays through the same audio) was silent, and the
// studio still showed "Mute" as if a microphone were on. A captured stream with no audio track now reads "No mic", flags
// "No microphone: viewers hear nothing", and a tap says how to fix it instead of muting nothing.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast-studio.js'), 'utf8');
const body = (name) => {
    const at = src.indexOf(`function ${name}(`);
    assert.ok(at > 0, `${name} is in broadcast-studio.js`);
    let depth = 0;
    for (let i = src.indexOf('{', at); i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
};

// noMic(): true only for a captured stream without an audio track.
const make = (stream) => new Function('localStream', `${body('noMic')}; return noMic;`)(() => stream);
const tracks = (a) => ({ getAudioTracks: () => Array.from({ length: a }) });
assert.strictEqual(make(null)(), false, 'nothing captured yet: no claim');
assert.strictEqual(make(tracks(0))(), true, 'a camera-only capture has no microphone');
assert.strictEqual(make(tracks(1))(), false, 'a microphone track: the usual Mute');

// The tap explains, and never toggles a mute that does nothing.
const toggle = body('toggleMic');
assert.match(toggle, /if \(noMic\(\)\) \{\s*say\('This stream has no microphone, so nobody hears you\. End it, then in Go live choose "Camera & Mic" instead of "Camera Only" and go live again\.', 'error'\);\s*return;/);

// The button and the flag say it.
assert.match(src, /label: silent \? 'No mic' : st\.micOff \? 'Unmute' : 'Mute'/);
// 12-13 (Maticus, from his robot's phone: "no massive red bar there"): said for the first seconds, then the Mic button says it.
assert.match(src, /if \(silent && Date\.now\(\) - st\.noMicSince < NO_MIC_NOTE_MS\) flags\.push\(\['fa-microphone-slash', 'No microphone: viewers hear nothing'\]\);/);
assert.match(src, /const NO_MIC_NOTE_MS = 8000;/);
// The words match Go live's own choices.
const ws = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast-workspace.js'), 'utf8');
assert.ok(ws.includes("label: 'Camera & Mic'") && ws.includes("label: 'Camera Only'"), 'Go live names the two modes as the message does');
console.log('studio: a stream without a microphone says so, and how to add one');
