'use strict';
// RobotStreamer's robot_page_load bucket (30 a minute) is shared by going live, saving a robot, viewer counts and
// control addresses. The log listener hears every robot, so one chatter typing code-shaped lines at thirty robots
// must not empty it: owner lookups take at most five calls a minute across all robots, and the streamer's own page
// load still goes out. A fake RobotStreamer on 127.0.0.1 answers; nothing goes to robotstreamer.com.
process.env.NODE_ENV = 'test';   // RS_API_TEST_ORIGIN counts only then: run alone, this file asked the real RobotStreamer
const assert = require('node:assert/strict');
const http = require('http');

const quietLog = console.log;
console.log = () => {};
console.warn = () => {};

const asked = [];
const fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
        const id = String(JSON.parse(raw).robot_id);
        asked.push(id);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ status: true, title_data: { robot_id: id, owner_id: '7', owner_name: 'robot-owner' } }));
    });
});

fake.listen(0, '127.0.0.1', async () => {
    try {
        process.env.RS_API_TEST_ORIGIN = `http://127.0.0.1:${fake.address().port}`;
        const client = require('../server/chat/chat-client');
        const logged = [];
        let allLogged;
        const thirty = new Promise((resolve) => { allLogged = resolve; });
        const log = (b) => { logged.push(b); if (logged.length === 30) allLogged(); };
        client.moderation = async (b) => { log(b); return { ok: true }; };
        client.moderationOutcome = async (b) => { log(b); return { ok: true, status: 200, data: { ok: true } }; };
        const rs = require('../server/integrations/robotstreamer-service');
        const rsLog = require('../server/integrations/rs-chat-log');
        const owner = require('../server/integrations/room-owner');
        owner._reset();
        rs._rsOutbound.hits.length = 0;

        for (let i = 0; i < 30; i++) {
            rsLog._frame(Buffer.from(JSON.stringify({ message: 'ov-claim-abcd', username: 'a-viewer', robot_id: 1000 + i })));
        }
        await thirty;
        assert.equal(logged.length, 30, 'every line is still logged');
        assert.equal(logged.some((b) => b.owns_channel === true), false, 'none from the robot’s owner');
        assert.ok(asked.length <= 5, `owner lookups took ${asked.length} of the minute’s 30 calls; at most 5`);
        assert.ok(rs._rsOutbound.hits.length <= 5, 'the shared bucket keeps room for everyone else');

        const page = await rs.robotPageLoad('streamer-token', '6980');
        assert.equal(page.title_data.robot_id, '6980', 'the streamer’s own page load still goes out');

        // A minute later the owner is looked up again (the limit is a window, not a switch).
        const realNow = Date.now;
        Date.now = () => realNow() + 61 * 1000;
        try {
            assert.equal(await owner.rsOwnsRoom({ robotId: '2000', senderName: 'robot-owner', text: 'ov-claim-abcd', load: (...a) => rs.robotPageLoad(...a) }), true);
        } finally { Date.now = realNow; }

        console.log = quietLog;
        console.log('room-owner-rs-budget: code lines at thirty robots take at most five RobotStreamer calls a minute');
        fake.close();
        process.exit(0);
    } catch (err) { console.log = quietLog; console.error(err); process.exit(1); }
});
