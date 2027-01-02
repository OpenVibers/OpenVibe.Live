'use strict';
// Actual public document renderer, no application, account, database, stream or network.
// Assert work counts rather than a machine-dependent millisecond threshold.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { performance } = require('node:perf_hooks');
const { publicPage } = require('./helpers/finished-first-paint');
const { warmHomeShell } = require('../server/web/document-response');
const root = path.resolve(__dirname, '..');
const publicDir = path.join(root, 'public');
const tracked = new Set(['index.html','fragments/home.html','css/critical-selectors.json','css/critical-home.json','css/critical-home-fx.json'].map(f=>path.join(publicDir,f)));
const original = fs.readFileSync;
let reads = 0;
fs.readFileSync = function(file, ...args) {
    if (typeof file === 'string' && tracked.has(path.resolve(file))) reads++;
    return original.call(this, file, ...args);
};
try {
    const start = performance.now();
    if (typeof warmHomeShell === 'function') assert.equal(warmHomeShell(),true,'boot warms static home');
    const before = reads, warmMs = performance.now()-start;
    const firstAt = performance.now(), { sent, res } = publicPage('/'), firstMs = performance.now()-firstAt;
    assert.equal(sent,true,'home rendered');
    assert.equal(reads-before,0,'first request does no cold template/subset reads');
    assert.ok(before >= 5,'boot did the static work');
    assert.ok(res.html.includes('data-ov-first-nav') && res.html.includes('id="page-home"') && res.html.includes('id="ov-assets"'),'actual home still renders');
    assert.equal(publicPage('/').res.html,res.html,'warm and later static sends are identical');
    const now = Date.now;
    try {
        const t = now();
        Date.now = () => t + 3000;
        const spent = reads;
        assert.equal(publicPage('/').res.html,res.html,'ordinary mtime recheck preserves the rendered page');
        assert.ok(reads-spent < before,'ordinary recheck does less tracked work than cold build');
        console.log('after recheck: '+(reads-spent)+' tracked file reads');
    } finally { Date.now = now; }
    const assets = require('../server/web/assets'), document = assets.document;
    try { assets.document = () => null; assert.equal(warmHomeShell(),false,'missing static files do not block boot'); }
    finally { assets.document = document; }
    const server = original(path.join(root,'server/index.js'),'utf8');
    const open = server.indexOf('server.listen(socketActivated');
    assert.ok(open>0 && server.lastIndexOf('warmHomeShell()',open)>server.indexOf('async function start()'),'normal boot warms before listening');
    console.log('home static shell warmed '+before+' tracked file reads in '+warmMs.toFixed(1)+'ms; first send '+firstMs.toFixed(1)+'ms, zero tracked reads');
} finally { fs.readFileSync = original; }
