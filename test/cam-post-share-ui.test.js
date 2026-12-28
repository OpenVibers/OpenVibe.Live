'use strict';
// The cam still's "Post to chat" button (public/js/app-channel.js, takeCamStill), run against a small stand-in DOM:
// the button says "Posted to chat" only when Chat took the line. An answer without `posted: true` (the shape an older
// server gives when Chat refused the line) or a refused request shows "Could not post to chat" and leaves the button
// ready to press again.
//   node test/cam-post-share-ui.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '../public/js/app-channel.js'), 'utf8');
const slotStart = src.indexOf('function _camSlotFor(');
const slotEnd = src.indexOf('function _updateCamButton(');
const start = src.indexOf('function _camShowPanel(');
const end = src.indexOf('function _wireCamButton(');
assert.ok(slotStart > 0 && slotEnd > slotStart && start > slotEnd && end > start, 'the cam code is where this test looks for it');

function setup(postAnswer) {
    let postBtn = null;
    const els = {
        'btn-cam': { disabled: false },
        'cam-still-panel': { style: {} },
        'cam-still-body': {
            set innerHTML(v) {
                postBtn = v.includes('btn-cam-post')
                    ? { textContent: 'Post to chat', disabled: false, handlers: {}, addEventListener(type, fn) { this.handlers[type] = fn; } }
                    : null;
            },
        },
    };
    const toasts = [];
    const ctx = {
        document: { getElementById: (id) => (id === 'btn-cam-post' ? postBtn : els[id] || null) },
        currentUser: { id: 1, username: 'alice' },
        currentStreamData: { id: 7, is_live: true, managed_stream_slug: 'whip' },
        showModal: () => {},
        toast: (msg, kind) => toasts.push({ msg, kind }),
        esc: (s) => String(s),
        api: async (url) => {
            if (url === '/cam/stills') {
                return { still: { pics_direct: 'https://pics.test/direct' }, share: { url: 'https://openvibe.cam/s/1', text: 'A still from whip' } };
            }
            if (url === '/cam/post-share') return postAnswer();
            throw new Error(`unexpected ${url}`);
        },
    };
    vm.createContext(ctx);
    vm.runInContext(`let _camBusy = false;\n${src.slice(slotStart, slotEnd)}\n${src.slice(start, end)}\nthis.take = takeCamStill;`, ctx);
    return { ctx, toasts, button: () => postBtn };
}

(async () => {
    // Chat took the line.
    {
        const { ctx, toasts, button } = setup(async () => ({ posted: true }));
        await ctx.take();
        await button().handlers.click();
        assert.strictEqual(button().textContent, 'Posted to chat');
        assert.strictEqual(button().disabled, true, 'a posted still is not posted twice');
        assert.deepStrictEqual(toasts, []);
    }

    // The server answered 200 but Chat did not take the line.
    {
        const { ctx, toasts, button } = setup(async () => ({ posted: false }));
        await ctx.take();
        await button().handlers.click();
        assert.strictEqual(button().textContent, 'Post to chat', 'the button does not claim the line was posted');
        assert.strictEqual(button().disabled, false, 'the viewer can try again');
        assert.deepStrictEqual(toasts, [{ msg: 'Could not post to chat', kind: 'error' }]);
    }

    // The server refused the request (502 from a Chat that is away).
    {
        const { ctx, toasts, button } = setup(async () => { throw { status: 502, message: 'Could not post to chat' }; });
        await ctx.take();
        await button().handlers.click();
        assert.strictEqual(button().textContent, 'Post to chat');
        assert.strictEqual(button().disabled, false);
        assert.deepStrictEqual(toasts, [{ msg: 'Could not post to chat', kind: 'error' }]);
    }

    process.stdout.write('cam-post-share-ui: all passed\n');
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
