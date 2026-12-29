#!/usr/bin/env node
'use strict';
// Are Live's brand files the versions the OpenVibe brand family lists (plan 149)?
//
//   node scripts/brand-family-check.js [family.json URL or file]
//
// Reads OpenVibe.Design's /brand/family.json (by default https://openvibe.design/brand/family.json) and compares it with
// Live's openvibe-shared pin: the same Shared release, the same revision for each file both name (the app icon, the
// brand face), Live's own favicon, touch icon, manifest and share card each at a revision, and no old local copy left in
// public/. Exit 0 when all match, 1 when one differs, 2 when the family cannot be read. Read-only: it changes nothing.
const fs = require('fs');
const brand = require('../server/web/brand-family');

async function load(where) {
    if (/^https?:\/\//.test(where)) {
        const res = await fetch(where, { signal: AbortSignal.timeout(10000) });
        if (!res.ok) throw new Error(`${where} answered ${res.status}`);
        return res.json();
    }
    return JSON.parse(fs.readFileSync(where, 'utf8'));
}

(async () => {
    const where = process.argv[2] || brand.FAMILY_URL;
    const result = brand.check(await load(where));
    const copies = brand.localCopies();
    const tag = (ok) => (ok ? 'same ' : 'DIFF ');
    console.log(`Brand family ${result.version}, from openvibe-shared ${result.shared.listed || '?'}`);
    console.log(`${tag(result.shared.ok)} openvibe-shared: Live ${result.shared.ours || 'not installed'}, family ${result.shared.listed || 'not listed'}`);
    for (const c of result.checked) console.log(`${tag(c.ok)} ${c.name}: Live ${c.ours || 'none'}, family ${c.listed || 'not listed'}`);
    for (const o of result.own) if (!o.ok) console.log(`DIFF  Live's ${o.name}: no revision at this pin`);
    for (const p of copies) console.log(`OLD   ${p}: a local copy in public/ (Shared's file answers this address)`);
    process.exit(result.ok && !copies.length ? 0 : 1);
})().catch((err) => { console.error(err.message); process.exit(2); });
