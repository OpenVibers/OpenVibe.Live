'use strict';
// A route whose own script did not arrive (12-11, UI note #478: RUM "loadHome is not defined" on the home page): the
// runtime counts a script tag the server sent as loaded even when it failed, so rendering again can never work. The
// route error's Try again reloads the page instead (which fetches the script fresh); any other render error still
// tries the render again. app.js's own whenRouteReady, run against a stand-in runtime.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
const from = app.indexOf('function whenRouteReady(pageId, render) {');
assert.ok(from >= 0, 'app.js has whenRouteReady');
const to = app.indexOf('\n}\n', from) + 3;
const source = app.slice(from, to);

function run(renderError) {
    const shown = [];
    let reloaded = 0;
    let renders = 0;
    const ctx = {
        console: { error() {} },
        location: { pathname: '/', reload: () => { reloaded += 1; } },
        _recordHistory() {}, _ovNavEnd() {}, _ovNavOn: false, _ovNavWaiting: false,
        window: {},
    };
    ctx.window.ov = ctx.ov = {
        gen: () => 1, isCurrent: () => true,
        route: () => ({ then: (ok) => ok() }),   // resolved at once (the server's tags count as loaded)
        showRouteError: (id, err, retry) => shown.push({ id, err, retry }),
    };
    vm.runInNewContext(`${source}\nwhenRouteReady('home', render);`, Object.assign(ctx, {
        render: () => { renders += 1; if (renders === 1) throw renderError; },
    }));
    return { shown, reloaded: () => reloaded, renders: () => renders };
}

// The route's own function is missing: Try again reloads, it does not render again.
let r = run(new ReferenceError('loadHome is not defined'));
assert.strictEqual(r.shown.length, 1, 'the route error is shown');
assert.strictEqual(r.shown[0].id, 'page-home');
r.shown[0].retry();
assert.strictEqual(r.reloaded(), 1, 'Try again reloads the page');
assert.strictEqual(r.renders(), 1, 'and does not render again against the missing script');

// Any other failure: Try again renders again, as before.
r = run(new TypeError('cannot read properties of null'));
r.shown[0].retry();
assert.strictEqual(r.reloaded(), 0);
assert.strictEqual(r.renders(), 2, 'rendered again');

console.log('route-missing-script-reloads: a route whose script did not arrive reloads on Try again');
