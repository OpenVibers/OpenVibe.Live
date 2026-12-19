'use strict';
// The always-on RobotStreamer chat log (the owner, 12-19): every chat frame RobotStreamer sends, from any robot and any
// sender, goes to Chat's relay_log; protocol and system frames do not; the listener never starts in tests or drills.
const assert = require('node:assert/strict');
const delivery = require('../server/chat/chat-delivery');

const sent = [];
delivery.moderate = async (action, fields) => { sent.push({ action, fields }); return { changes: 1 }; };
const rsLog = require('../server/integrations/rs-chat-log');

const frame = (o) => rsLog._frame(Buffer.from(JSON.stringify(o)));
frame({ message: 'hello from another robot', username: 'SomeViewer', robot_id: 1200, stream_name: 'Other robot', avatar: 'https://example.test/a.png' });
frame({ message: 'and the owner robot', username: 'OtherViewer', robot_id: '9747', stream_name: 'Desktop' });
frame({ type: 'RS_PING', message: 'ping' });
frame({ type: 'history', message: '{}' });
frame({ type: 'your_info', message: 'x', username: 'me' });
frame({ message: '{"user_name":"someone"}', username: 'SomeViewer', robot_id: 1200 });
frame({ message: 'robot notice', username: '[RS BOT]', robot_id: 1200 });
frame({ message: '   ', username: 'SomeViewer', robot_id: 1200 });
frame({ message: 'no name', robot_id: 1200 });
assert.doesNotThrow(() => rsLog._frame(Buffer.from('not json')));

assert.equal(sent.length, 2, 'two chat lines logged, every protocol/system/empty frame skipped');
assert.ok(sent.every((s) => s.action === 'relay-log'));
assert.deepEqual({ ...sent[0].fields, sent_at: 'x' }, { platform: 'rs', channel: '1200', channel_name: 'Other robot', username: 'SomeViewer',
    message: 'hello from another robot', avatar_url: 'https://example.test/a.png', sent_at: 'x', hidden: false });
assert.equal(sent[1].fields.channel, '9747');
assert.ok(!Number.isNaN(Date.parse(sent[0].fields.sent_at)));

assert.equal(rsLog.start(), false, 'never starts under NODE_ENV=test');
assert.equal(rsLog.status().running, false);
console.log('rs-chat-log: chat frames from any robot are logged; protocol, system and empty frames are not; off in tests');
