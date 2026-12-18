'use strict';
// Task AA review fix: the remembered device is marked saved only after POST /broadcast-device answers ok; a failed or
// dropped write clears the in-flight state so the next observe retries and the other device sees the choice.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/broadcast.js'), 'utf8');
const fn = (name) => {
    const start = src.search(new RegExp(`(async )?function ${name}\\(`));
    assert.ok(start >= 0, `broadcast.js has ${name}`);
    let i = src.indexOf('{', src.indexOf(')', start)), depth = 0;
    for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
    return src.slice(start, i + 1);
};

(async () => {
    let attempts = 0;
    let answer = () => Promise.resolve({ ok: false, status: 503 });
    const fetch = (url, opts) => {
        attempts += 1;
        assert.match(url, /\/api\/streams\/42\/broadcast-device$/);
        assert.deepStrictEqual(JSON.parse(opts.body), { device: 'desktop' });
        return answer();
    };
    const localStorage = { getItem: () => 'token' };
    const remember = new Function('fetch', 'localStorage', `${fn('_bcRememberDevice')}\nreturn _bcRememberDevice;`)(fetch, localStorage);
    const ss = { streamData: { id: 42, broadcast_device: null } };
    remember(ss, 'desktop');
    remember(ss, 'desktop'); // in flight: no duplicate write
    assert.strictEqual(attempts, 1, 'one write in flight');
    await Promise.resolve(); await Promise.resolve();
    assert.strictEqual(attempts, 1);
    assert.strictEqual(ss._bcSavedDevice, undefined, 'a failed write does not mark the device saved');
    assert.strictEqual(ss._bcSavingDevice, null, 'the in-flight state clears on a failed response');
    assert.strictEqual(ss.streamData.broadcast_device, null, 'the local baseline is not updated before success');

    answer = () => Promise.resolve({ ok: true });
    remember(ss, 'desktop');
    assert.strictEqual(attempts, 2, 'the next observe retries after a failed write');
    await Promise.resolve(); await Promise.resolve();
    assert.strictEqual(ss._bcSavedDevice, 'desktop', 'saved only after response.ok');
    assert.strictEqual(ss.streamData.broadcast_device, 'desktop');
    assert.strictEqual(ss._bcSavingDevice, null);
    remember(ss, 'desktop');
    await Promise.resolve();
    assert.strictEqual(attempts, 2, 'a saved device is not written again');

    const dropped = { streamData: { id: 42, broadcast_device: null } };
    let thrown = 0;
    const rejectOnce = () => { thrown += 1; return Promise.reject(new Error('network dropped')); };
    const rememberDrop = new Function('fetch', 'localStorage', `${fn('_bcRememberDevice')}\nreturn _bcRememberDevice;`)(rejectOnce, localStorage);
    rememberDrop(dropped, 'phone');
    await Promise.resolve(); await Promise.resolve();
    assert.strictEqual(thrown, 1);
    assert.strictEqual(dropped._bcSavedDevice, undefined, 'a rejected write is not saved');
    assert.strictEqual(dropped._bcSavingDevice, null, 'a rejected write clears the in-flight state for retry');
    console.log('broadcast-device-retry: saved only after ok, failed writes clear in-flight and retry');
})().catch((e) => { console.error(e); process.exit(1); });
