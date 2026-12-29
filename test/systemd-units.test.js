'use strict';
/**
 * The systemd units Live runs under (deploy/systemd, and deploy/systemd/release for the release layout).
 *
 * From 2026-09-25 to 2026-09-26 the release layout's socket unit still listened on 0.0.0.0:3000 (the
 * 2026-09-23 loopback fix had reached only the in-place copy) and carried NonBlocking= in [Socket],
 * which systemd ignores. Installing it dropped the socket's descriptor, the service bound the port
 * itself on 0.0.0.0, Live answered on the public IP past Cloudflare and nginx, and every restart
 * refused connections for a moment. So:
 *   - both copies are the same file (one socket, one drop-in);
 *   - the socket listens on loopback only, and NonBlocking= lives in the service drop-in;
 *   - the process binds loopback in production when systemd did not hand it a socket.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', 'deploy', 'systemd');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');

for (const f of ['openvibe-live.socket', path.join('openvibe-live.service.d', 'socket.conf')]) {
    assert.strictEqual(read('release', f), read(f), `deploy/systemd/release/${f} is the same file as deploy/systemd/${f}`);
}

const socket = read('openvibe-live.socket');
const section = (text, name) => (text.split(/^\[/m).find((s) => s.startsWith(`${name}]`)) || '');
const listens = [...section(socket, 'Socket').matchAll(/^ListenStream=(.+)$/gm)].map((m) => m[1].trim());
assert.deepStrictEqual(listens, ['127.0.0.1:3000'], 'the socket listens on loopback only');
assert.ok(!/^NonBlocking=/m.test(section(socket, 'Socket')), 'NonBlocking= is a [Service] option, not a [Socket] one');
assert.ok(!/^PartOf=/m.test(section(socket, 'Unit')), 'no PartOf=: the socket outlives every restart');
assert.match(section(read('openvibe-live.service.d', 'socket.conf'), 'Service'), /^NonBlocking=true$/m);

// The media plane's example unit and Live's drop-in (docs/media-plane.md): the plane outlives every Live restart and
// starts again by itself; neither unit stops the other; it runs sandboxed as the service user, writing only the speech
// spool; its memory is bounded.
const plane = read('media-plane', 'openvibe-live-media.service.example');
const planeService = section(plane, 'Service');
assert.ok(!/^(PartOf|BindsTo|Requires|Requisite)=.*openvibe-live\.service/m.test(plane), 'nothing ties the plane to Live\'s unit');
assert.match(planeService, /^Restart=always$/m, 'the plane starts again by itself');
assert.match(planeService, /^User=ubuntu$/m, 'as the service user, not root');
for (const line of [/^NoNewPrivileges=true$/m, /^PrivateTmp=true$/m, /^ProtectSystem=strict$/m, /^ProtectHome=read-only$/m, /^MemoryMax=\S+$/m,
    /^RuntimeDirectory=openvibe-live-media$/m, /^RuntimeDirectoryPreserve=yes$/m, /^ReadWritePaths=\/opt\/openvibe\.live\/shared\/data\/asr$/m,
    /^WorkingDirectory=\/opt\/openvibe\.live\/media-plane$/m]) {
    assert.match(planeService, line, `the plane's unit says ${line}`);
}
// A plane that dies or stops lets go at once: whatever it left in the unit is ended too, within 5 s, not the default 90 s
// in which an FFmpeg that ignores SIGTERM held its destination's one publish slot.
assert.match(planeService, /^KillMode=control-group$/m, 'the rest of the unit ends with the plane');
const stopSec = /^TimeoutStopSec=(\d+)s?$/m.exec(planeService);
assert.ok(stopSec && Number(stopSec[1]) > 0 && Number(stopSec[1]) <= 6, `the plane's unit sends SIGKILL within 6 s of SIGTERM: ${stopSec && stopSec[0]}`);
assert.ok(!/^(SendSIGKILL=no|KillSignal=SIGKILL)$/m.test(planeService), 'the plane still gets its SIGTERM first, and SIGKILL follows');
assert.doesNotMatch(plane, /\/current\//, 'the plane runs its own pinned release, never current');
const dropIn = read('media-plane', 'openvibe-live.service.d-media-plane.conf.example');
assert.match(section(dropIn, 'Unit'), /^Wants=openvibe-live-media\.service$/m, 'Live wants the plane');
assert.ok(!/^(Requires|BindsTo|PartOf)=/m.test(dropIn), 'and stopping either never stops the other');
assert.match(section(dropIn, 'Service'), /^ReadWritePaths=\/run\/openvibe-live-media$/m, 'Live reaches the plane\'s socket');

// The fallback bind when there is no LISTEN_FDS.
const load = (env) => {
    const keep = { ...process.env };
    for (const k of ['NODE_ENV', 'HOST', 'LISTEN_HOST', 'BASE_URL']) delete process.env[k];
    Object.assign(process.env, env);
    for (const k of Object.keys(require.cache)) if (k.endsWith(`${path.sep}server${path.sep}config.js`)) delete require.cache[k];
    try { return require('../server/config'); } finally { process.env = keep; }
};
assert.strictEqual(load({ NODE_ENV: 'production', HOST: '0.0.0.0', BASE_URL: 'https://openvibe.live' }).listenHost, '127.0.0.1', 'production binds loopback whatever HOST says');
assert.strictEqual(load({ NODE_ENV: 'production', LISTEN_HOST: '10.0.0.5', BASE_URL: 'https://openvibe.live' }).listenHost, '10.0.0.5', 'LISTEN_HOST overrides');
assert.strictEqual(load({ NODE_ENV: 'development' }).listenHost, '0.0.0.0', 'development keeps HOST (default 0.0.0.0)');
assert.strictEqual(load({ NODE_ENV: 'production', HOST: '0.0.0.0', BASE_URL: 'https://openvibe.live' }).host, '0.0.0.0', 'HOST still builds URLs');

// The wrapper only hands release-layout deploys to ovhost; its host strategy owns the socket rule.
const wrapper = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'scripts', 'deploy.sh'), 'utf8');
assert.match(wrapper, /^STRATEGY=release-layout$/m);
assert.match(wrapper, /deploy-api/);
assert.doesNotMatch(wrapper, /LEGACY|exec bash/);

console.log('systemd units: all checks passed');
