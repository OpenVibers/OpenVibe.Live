'use strict';
// Metadata-only fixtures: no relay connection, external platform, real message,
// account, moderation operation or Chat request. The production serializers
// are given invented values and the compatibility result is an inert object.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const read = name => fs.readFileSync(path.join(__dirname, '..', 'server', name), 'utf8');

function fieldsFor(value) {
    const fields = [];
    const source = read('chat/relay-log.js');
    const module = { exports: {} };
    vm.runInNewContext(source, { module, require: () => ({ moderate: (_action, body) => fields.push(body) }) });
    module.exports.logRelay({ platform:'example', username:'example', message:'Example text', platformMessageId:value });
    return JSON.parse(JSON.stringify(fields[0]));
}

test('the relay-log metadata preserves a native message id or leaves it out', () => {
    for (const [input, expected] of [['fixture-Msg:1_2', 'fixture-Msg:1_2'], [123, '123'], ['x'.repeat(511),'x'.repeat(511)], ['x'.repeat(512),'x'.repeat(512)]]) {
        assert.equal(fieldsFor(input).platform_message_id, expected);
    }
    for (const input of [undefined, null, '', '  ', 'two words', 'x'.repeat(513), {}, -1, 0, 1.5, Number.MAX_SAFE_INTEGER+1]) {
        assert.equal(Object.hasOwn(fieldsFor(input), 'platform_message_id'), false);
    }
});

test('the producers carry their native message metadata rather than a person id', () => {
    const source = read('integrations/chat-relay-service.js');
    const extract = source.match(/platformMessageId = (\/.*?\/\.exec\(tagsStr\)\?\.\[1\]);/);
    assert.ok(extract, 'Twitch uses the exact incoming id tag');
    const tag = tagsStr => vm.runInNewContext(extract[1], { tagsStr });
    assert.equal(tag('user-id=fixture-person;id=fixture-line'), 'fixture-line');
    assert.equal(tag('user-id=fixture-person'), undefined);
    assert.match(source, /platformMessageId: payload\.id/);
    assert.match(source, /platformMessageId: it\.id/);
    assert.match(source, /platformMessageId: renderer\.id/);
    assert.match(source, /platformMessageId: extras\.platformMessageId/);
});

function fixture(accept) {
    const source = read('chat/chat-delivery.js');
    const start = source.indexOf('function defined(o)');
    const end = source.indexOf('function messageBody(body)', start);
    const moderateStart = source.indexOf('let relayIdRest = 0;');
    const moderate = source.indexOf('async function moderate(action, fields', end);
    const moderateEnd = source.indexOf('const LOG_FIELDS', moderate);
    assert.ok(start >= 0 && end > start && moderate > end && moderateEnd > moderate);
    const code = source.slice(start, end) + source.slice(moderateStart >= 0 ? moderateStart : moderate, moderateEnd);
    const seen = [];
    let keys = 0, now = 100;
    const tryBody = async body => {
        const plain = JSON.parse(JSON.stringify(body));
        seen.push(plain);
        return accept(plain);
    };
    const client = {
        key: () => 'fixture-key-' + ++keys,
        moderationOutcome: tryBody,
        moderation: async body => { const r = await tryBody(body); return r.ok ? r.data : null; }
    };
    const send = vm.runInNewContext(code + '\nmoderate', { client, Date:{ now:()=>now } });
    return { send, seen, time: value => { now = value; } };
}

const ok = { ok:true, data:{ ok:true } };
const invalid = { ok:false, status:400, data:{ error:'Invalid fields' } };
const meta = { platform_message_id:'fixture-id', owns_channel:true, message:'Example line' };

test('the optional id is kept when the receiver understands it', async () => {
    const f = fixture(() => ok);
    await f.send('relay-log', meta);
    assert.equal(f.seen.length, 1);
    assert.equal(f.seen[0].platform_message_id, 'fixture-id');
    assert.equal(f.seen[0].owns_channel, true);
});

test('an older receiver keeps the line and the other supported field with the same key', async () => {
    const f = fixture(b => b.platform_message_id ? invalid : ok);
    assert.deepEqual(JSON.parse(JSON.stringify(await f.send('relay-log', meta))), ok.data);
    assert.equal(f.seen.length, 2);
    assert.equal(f.seen[0].platform_message_id, 'fixture-id');
    assert.equal(Object.hasOwn(f.seen[1], 'platform_message_id'), false);
    assert.equal(f.seen[1].owns_channel, true);
    assert.equal(f.seen[0].key, f.seen[1].key);
    await f.send('relay-log', meta);
    assert.equal(f.seen.length, 3);
    assert.equal(Object.hasOwn(f.seen[2], 'platform_message_id'), false);
    f.time(100+599999);
    await f.send('relay-log', meta);
    assert.equal(Object.hasOwn(f.seen[3], 'platform_message_id'), false);
    f.time(100+600000);
    await f.send('relay-log', meta);
    assert.equal(f.seen[4].platform_message_id, 'fixture-id', 'the earlier compatibility rest is not permanent');
    f.time(100+600001);
    await f.send('relay-log', meta);
    assert.equal(Object.hasOwn(f.seen.at(-1), 'platform_message_id'), false, 'another explicit field refusal began a new rest');
});

test('when neither optional field is understood the neutral line still has one key', async () => {
    const f = fixture(b => b.platform_message_id || b.owns_channel ? invalid : ok);
    assert.deepEqual(JSON.parse(JSON.stringify(await f.send('relay-log', meta))), ok.data);
    assert.equal(f.seen.length, 3);
    assert.equal(new Set(f.seen.map(b=>b.key)).size, 1);
    assert.equal(f.seen[1].owns_channel, true);
    assert.equal(Object.hasOwn(f.seen[2], 'platform_message_id'), false);
    assert.equal(Object.hasOwn(f.seen[2], 'owns_channel'), false);
});

test('unrelated failures do not trigger an optional-field retry', async () => {
    for (const r of [{ok:false,status:500,data:{error:'Unavailable'}}, {ok:false,status:400,data:{error:'Invalid message'}}]) {
        const f = fixture(() => r);
        assert.equal(await f.send('relay-log', meta), null);
        assert.equal(f.seen.length, 1);
    }
});

test('a refusal naming the other field does not remove a supported native id', async () => {
    const f = fixture(b => b.owns_channel ? {ok:false,status:400,data:{error:'Invalid owns_channel'}} : ok);
    assert.deepEqual(JSON.parse(JSON.stringify(await f.send('relay-log', meta))), ok.data);
    assert.equal(f.seen.length, 2);
    assert.equal(f.seen[0].key, f.seen[1].key);
    assert.equal(f.seen[1].platform_message_id, 'fixture-id');
    assert.equal(Object.hasOwn(f.seen[1], 'owns_channel'), false);
});

test('a legacy line without the new field keeps the old behavior', async () => {
    const f = fixture(() => ok);
    assert.deepEqual(JSON.parse(JSON.stringify(await f.send('relay-log', {message:'Example line'}))), ok.data);
    assert.equal(f.seen.length, 1);
    assert.equal(Object.hasOwn(f.seen[0], 'platform_message_id'), false);
});
