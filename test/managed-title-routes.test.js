'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
process.env.NODE_ENV = 'test';
process.env.LIVE_AUTO_TITLE_V2 = '1';
process.env.AI_SERVICE = 'off';
const express = require('express');
const db = require('../server/db/database');
const { requireAuth } = require('../server/auth/auth');
const titleRoutes = require('../server/streaming/managed-title-routes');

const headers = (token, extra) => ({ ...(token ? { authorization: 'Bearer ' + token } : {}), ...extra });
const fixed = Date.now();
const sqlDate = (ms) => new Date(ms).toISOString().replace('T',' ').slice(0, 19);
const MARKER = 'x-openvibe-auto-title';

function request(server, method, path, token, body, extra) {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? null : JSON.stringify(body);
        const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path,
            headers: headers(token, { ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...extra }),
        }, (res) => {
            let text = '';
            res.on('data', c => { text += c; });
            res.on('end', () => {
                let json; try { json = JSON.parse(text); } catch { /* no body or not JSON */ }
                resolve({ status: res.statusCode, json, text, headers: res.headers });
            });
        });
        req.on('error', reject); req.end(data);
    });
}

const byRow = async (id, name, role = 'streamer') => db.run(
    "INSERT INTO users (id,username,display_name,email,password_hash,role) OVERRIDING SYSTEM VALUE VALUES (?,?,?,?,'fixture',?)",
    [id,name,name,name+'@fixture.invalid',role]);
const createSlot = async (user_id, slug, title) => (await db.createManagedStream({user_id, slug, title,
    protocol:'webrtc', stream_key: slug + '-synthetic'})).lastInsertRowid;
const session = async (user, slot, title, started, active = 0) => (await db.run(
    "INSERT INTO streams (user_id,managed_stream_id,title,is_live,started_at,category) VALUES (?,?,?,?,?,'Music') RETURNING id",
    [user,slot,title,active,sqlDate(started)])).lastInsertRowid;
const tok = async (id, scopes) => (await db.createApiToken(id, 'synthetic title test', scopes)).token;
const pathFor = (id, path = 'auto-title') => '/api/streams/managed/' + id + '/' + path;

async function start() {
    await db.initDb();
    await byRow(1,'vinyl', 'streamer'); await byRow(2,'stranger','admin');
    const slot = await createSlot(1,'market','Current tune');
    const empty = await createSlot(1,'blank','None');
    const neverUsed = await createSlot(1,'unused','Unused slot');
    const alien = await createSlot(2,'alien','Foreign active slot');
    const owner = await tok(1,['stream']), readOnly = await tok(1,['read']), other = await tok(2,['stream']);
    const live = await session(1,slot,'Current tune',fixed - 60000,1);
    await session(2,alien,'Foreign prior story',fixed - 1000000);
    await session(1,slot,'Future snapshot',fixed + 86400000);
    await session(1,slot,'Warehouse finds | listening',fixed - 6 * 86400000);
    await session(1,slot,'Night Market | listening',fixed - 7 * 86400000);
    await session(1,slot,'Taking the river walk',fixed - 14 * 86400000);
    await session(1,slot,'Quiet listening session',fixed - 16 * 86400000);
    await session(1,slot,'Sunday sale finds',fixed - 18 * 86400000);
    await session(1,slot,'Late night tea',fixed - 19 * 86400000);
    // The same local account's other slot and another owner must never enter this creator+slot input.
    await session(1,empty,'Wrong slot title',fixed - 1500000);
    await db.run("INSERT INTO stream_timeline_events (stream_id,user_id,kind,start_sec,text,label) VALUES (?,?, 'speech', 20, ?, NULL), (?,?, 'sound', 26, NULL, ?)", [
        live,1,'PRIVATE RAW TRANSCRIPT CANARY',live,1,'Needle crackle']);
    const signal = (kind, label, confidence, observed = fixed - 200) => db.run("INSERT INTO stream_auto_title_signal (stream_id,kind,source_id,observed_ms,category,confidence,fingerprint,label) VALUES (?,?,?,?,'topic',?,?,?)",
        [live,kind,kind+'-'+label,observed,confidence,label,label]);
    await signal('frame','Vinyl records','detected');
    await signal('transcript','Vinyl records','detected');
    await signal('chat','Unverified claim','detected');
    await signal('frame','Stale hidden signal','confirmed',fixed - 24 * 3600000);

    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    let calls = 0, callArgs, pendingRelease, began;
    const fake = async (options) => {
        calls++; callArgs = options;
        if (began) { began(); await new Promise(r => { pendingRelease = r; }); }
        return { json: { suggestions: [
            { title: 'Night Market | Vinyl records', evidence_ids: ['k','l1'], why: 'PRIVATE MODEL REASON CANARY' },
            { title: 'Night market with a surprise guest', evidence_ids: ['k'] },
            { title: 'Night Market 1342', evidence_ids: ['k'] },
            { title: 'Night Market with <img>', evidence_ids: ['k'] },
            { title: 'Night market ' + String.fromCodePoint(0x202e) + 'XYZ', evidence_ids: ['k'] },
            { title: 'Night market', evidence_ids: ['ghost'] },
        ] } };
    };
    const isolated = express();
    const browserOrigin = 'https://fixture.openvibe.tools';
    isolated.use(require('cors')({ origin:[browserOrigin], credentials:true }));
    isolated.use(express.json());
    const router = express.Router();
    titleRoutes.mount(router, { requireAuth, db, v2: true, completeTitle: fake });
    isolated.use('/api/streams', router);
    const dark = express();
    dark.use(express.json());
    const darkRouter = express.Router();
    titleRoutes.mount(darkRouter, { requireAuth, v2: false });
    darkRouter.put('/managed/:id/auto-title', (_req,res) => res.json({ legacy: true }));
    dark.use('/api/streams', darkRouter);

    const pilotApp = express();
    pilotApp.use(express.json());
    const pilotRouter = express.Router();
    titleRoutes.mount(pilotRouter, { requireAuth, db, v2: true, pilot: true, allows: id => id === 1 });
    pilotRouter.get('/managed/:id/auto-title', (_req,res) => res.json({ legacy: true }));
    pilotRouter.put('/managed/:id/auto-title', (_req,res) => res.json({ legacy: true }));
    pilotApp.use('/api/streams', pilotRouter);
    const pilotService = titleRoutes.createManagedTitleService({ db, v2: true, allows: id => id === 1 });

    const listen = async (a) => {
        const s = http.createServer(a).listen(0, '127.0.0.1');
        if (!s.listening) await new Promise(r => s.once('listening',r));
        return s;
    };
    const [server, testServer, darkServer, pilotServer] = await Promise.all([listen(app),listen(isolated),listen(dark),listen(pilotApp)]);
    const req = (method, path, token = owner, body, extra) => request(server,method,path,token,body,extra);
    const aiReq = (path = pathFor(slot,'title-suggestions'), token = owner) => request(testServer,'GET',path,token);
    try {
        const config = pathFor(slot), suggest = pathFor(slot,'title-suggestions');
        assert.equal((await req('GET',config,null)).status,401);
        assert.equal((await req('GET',config,other)).status,404, 'staff moderation does not spend or read');
        assert.equal((await req('GET',config,readOnly)).status,403);
        assert.equal((await req('GET',suggest,null,undefined,{cookie:'ov_token='+owner,'Sec-Fetch-Site':'cross-site'})).status,403);
        assert.equal((await req('GET',pathFor(-1))).status,400);
        assert.equal((await req('GET',pathFor(String(slot)+'x'))).status,400);
        assert.equal((await req('GET',pathFor('9007199254740993'))).status,400);
        assert.equal((await req('PUT', config,owner,{ enabled:'true' })).status,400);
        assert.equal((await req('PUT', config,owner,{ mode:'manual' })).status,400);
        assert.equal((await req('PUT', config,owner,{ seed_title:'http://bad.invalid/a' })).status,400);
        assert.equal((await req('PUT', config,owner,{ instructions:'x'.repeat(601) })).status,400);
        assert.equal((await req('PUT', config,owner,{ user_id:2,enabled:true })).status,400);
        assert.equal((await req('PUT', config,readOnly,{ enabled:true })).status,403);
        assert.equal((await req('GET',suggest+'?limit=11')).status,400);
        assert.equal((await req('GET',suggest+'?limit=6&limit=8')).status,400);
        assert.equal((await req('GET',suggest+'?time_zone=invalid')).status,400);
        assert.equal((await request(testServer,'HEAD',suggest,owner)).status,405);
        assert.equal(calls,0);
        assert.equal((await req('GET',config)).json.enabled,false);
        const crossOrigin = await request(testServer,'GET',config,owner,undefined,{Origin:browserOrigin});
        assert.equal(crossOrigin.status,200,crossOrigin.text);
        assert.equal(crossOrigin.headers['access-control-allow-origin'],browserOrigin);
        assert.equal(crossOrigin.headers['access-control-expose-headers'].toLowerCase(),MARKER);
        assert.equal(crossOrigin.headers[MARKER],'2');
        const preflight = await request(testServer,'OPTIONS',config,null,undefined,{ Origin:browserOrigin,
            'Access-Control-Request-Method':'PUT','Access-Control-Request-Headers':'authorization, x-openvibe-auto-title, content-type' });
        assert.equal(preflight.status,204);
        assert.match(preflight.headers['access-control-allow-headers'],/x-openvibe-auto-title/i);
        assert.equal(await require('../server/streaming/title-budget').completionOptions(1),null,'no implicit paid provider');
        assert.deepEqual((await req('GET',pathFor(neverUsed,'title-suggestions'))).json,{suggestions:[]}, 'empty evidence never produces padding');
        const locked = await req('PUT',config,owner,{enabled:true,mode:'lock',seed_title:'  Night Market ',keyword:'vinyl',instructions:'lowercase, short'});
        assert.equal(locked.status,200,locked.text);
        assert.equal(locked.headers[MARKER],'2');
        assert.equal(locked.headers['cache-control'],'no-store');
        assert.deepEqual(locked.json,{enabled:true,mode:'lock',seed_title:'Night Market',keyword:'vinyl',
            instructions:'lowercase, short',next_check_at:null,last_signal:{kind:'chat',at:new Date(fixed-200).toISOString()},history:[]});
        assert.deepEqual((await req('GET',config)).json,locked.json);

        const deterministic = await req('GET',suggest+'?keyword=Night%20Market&limit=6&time_zone=America%2FLos_Angeles');
        assert.equal(deterministic.status,200,deterministic.text);
        assert.equal(deterministic.json.suggestions.length,6);
        assert.ok(deterministic.json.suggestions.some(s => s.title==='Night Market | listening'));
        assert.ok(deterministic.json.suggestions.some(s => s.title === 'Needle crackle' && s.source === 'live'));
        assert.ok(deterministic.json.suggestions.every(s => !/wrong slot|future|foreign/i.test(s.title)));
        assert.equal((await db.get('SELECT count(*)::int AS n FROM ai_usage')).n,0, 'dark AI budget never becomes generic spend');

        // Refused scope/ownership and HEAD cannot invoke the one-call suggestions port.
        assert.equal((await aiReq(suggest,other)).status,404);
        assert.equal((await aiReq(suggest,readOnly)).status,403);
        assert.equal(calls,0);
        const proposed = await aiReq(suggest+'?keyword=Night%20Market&limit=8&time_zone=America%2FLos_Angeles');
        assert.equal(proposed.status,200,proposed.text);
        assert.equal(calls,1);
        assert.equal(Number(callArgs.ownerUserId),1);
        const send = JSON.parse(callArgs.user);
        assert.equal(send.evidence.find(e => e.id === 'l1').text,'Vinyl records');
        assert.ok(send.evidence.some(e=>e.local_day && e.local_part_of_day && Number.isFinite(e.days_ago)));
        for (const bad of ['PRIVATE RAW','Unverified','Stale hidden','foreign','Wrong slot','Future snapshot']) assert.ok(!callArgs.user.includes(bad),bad);
        assert.ok(proposed.json.suggestions.some(s => s.title==='Night Market | Vinyl records' && s.source === 'live'));
        assert.ok(proposed.json.suggestions.every(s => !/surprise guest|1342|private model|<img>/i.test(JSON.stringify(s))));
        assert.deepEqual(Object.keys(proposed.json.suggestions[0]).sort(),['source','title','why']);

        const ready = new Promise(r => { began = r; });
        const pending = aiReq();
        await ready;
        assert.equal((await aiReq()).status,429,'only one concurrent suggestions call per local owner');
        pendingRelease(); began = null;
        assert.equal((await pending).status,200);
        assert.equal(calls,2);
        const disposable = await db.createApiToken(1, 'revoked during one title request', ['stream']);
        const spentBeforeRevoke = new Promise(r => { began = r; });
        const staleResponse = aiReq(suggest,disposable.token);
        await spentBeforeRevoke;
        await db.revokeApiToken(disposable.id,1);
        pendingRelease(); began = null;
        assert.equal((await staleResponse).status,404,'revoked stream grant cannot receive a late answer');
        assert.equal(calls,3);

        assert.equal((await req('PUT',config,owner,{enabled:true,mode:'auto',seed_title:null})).json.seed_title,'');
        const before = await db.get('SELECT v2_version FROM stream_auto_title WHERE managed_stream_id = ?',[slot]);
        assert.equal((await req('PUT','/api/streams/managed/'+slot,owner,{title:'Manual slot title'})).status,200);
        assert.equal((await req('PUT','/api/streams/'+live,owner,{title:'Manual current title'})).status,200);
        const after = await db.get('SELECT v2_version FROM stream_auto_title WHERE managed_stream_id = ?',[slot]);
        assert.equal(Number(after.v2_version),Number(before.v2_version)+2);
        assert.equal((await req('GET',config)).json.history[0].title,'Manual current title');
        assert.equal((await req('GET',config)).json.history[0].reason,'Manual title edit');
        const manualEvent = await db.get("SELECT text,label, start_sec FROM stream_timeline_events WHERE stream_id = ? AND kind = 'title'",[live]);
        assert.equal(manualEvent.text,'Manual current title');
        assert.ok(manualEvent.start_sec >= 0);
        assert.equal((await req('PUT','/api/streams/'+live,owner,{title:'Manual current title'})).status,200);
        assert.equal(Number((await db.get('SELECT v2_version FROM stream_auto_title WHERE managed_stream_id = ?',[slot])).v2_version),Number(after.v2_version), 'identical resend does not move the fence');
        assert.equal((await db.get("SELECT count(*)::int AS n FROM stream_timeline_events WHERE stream_id = ? AND kind = 'title'",[live])).n,1);

        await global.__ovLiveDdl("CREATE FUNCTION d20_fixture_reject_title() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind = 'title' AND NEW.text = 'Rollback requested' THEN RAISE EXCEPTION 'fixture denied title publication'; END IF; RETURN NEW; END $$; CREATE TRIGGER d20_fixture_title BEFORE INSERT ON stream_timeline_events FOR EACH ROW EXECUTE FUNCTION d20_fixture_reject_title()");
        assert.equal((await req('PUT','/api/streams/'+live,owner,{title:'Rollback requested'})).status,500);
        assert.equal((await db.get("SELECT title FROM streams WHERE id = ?",[live])).title,'Manual current title');
        assert.equal(Number((await db.get('SELECT v2_version FROM stream_auto_title WHERE managed_stream_id = ?',[slot])).v2_version),Number(after.v2_version),'title and fence rolled back together');
        assert.equal((await req('GET',config)).json.history[0].title,'Manual current title');

        const longTitle = 'A specific creator title with their own #punctuation kept exactly ' + 'stream notes '.repeat(4).trim();
        assert.equal((await req('PUT','/api/streams/'+live,owner,{title:longTitle})).status,200);
        assert.equal((await req('GET',config)).json.history[0].title,longTitle,'history uses the exact committed title, not the old 80-character AI cleaner');

        const noEvidence = await req('GET',pathFor(empty,'title-suggestions')+'?limit=10');
        assert.deepEqual(noEvidence.json.suggestions.map(s => s.title),['Wrong slot title'],'honest shortage');
        const nonPilotSettings = pathFor(alien);
        const pilotCall = (method,path,token,body,extra) => request(pilotServer,method,path,token,body,extra);
        assert.equal((await pilotCall('GET',config,owner)).headers[MARKER],'2');
        assert.deepEqual((await pilotCall('GET',nonPilotSettings,other)).json,{legacy:true});
        assert.deepEqual((await pilotCall('PUT',nonPilotSettings,other,{enabled:true})).json,{legacy:true});
        assert.equal((await pilotCall('PUT',nonPilotSettings,other,{enabled:true,mode:'lock'})).status,409);
        assert.equal((await pilotCall('PUT',nonPilotSettings,other,{enabled:true},{[MARKER]:'2'})).status,409);
        assert.equal((await pilotCall('GET',pathFor(alien,'title-suggestions'),other)).status,409);
        assert.equal((await pilotCall('GET',suggest,other)).status,404);
        assert.equal((await pilotCall('GET',pathFor(alien,'title-suggestions'),null)).status,401);
        await assert.rejects(pilotService.set({actor:{id:2},slotId:alien,settings:{enabled:true}}),{status:409});
        await assert.rejects(pilotService.suggest({actor:{id:2},slotId:slot}),{status:404});

        assert.equal((await request(darkServer,'PUT',config,owner,{mode:'lock',enabled:true})).status,409);
        assert.equal((await request(darkServer,'PUT',config,owner,{enabled:true}, {'X-OpenVibe-Auto-Title':'2'})).status,409);
        assert.deepEqual((await request(darkServer,'PUT',config,owner,{enabled:true})).json,{legacy:true});
        assert.equal((await request(darkServer,'GET',suggest,owner)).status,404);
        console.log('managed title HTTP: actual stream-scope tokens, dark fallback, 6–10 bounded evidence and shortage, one AI call, title fence and timeline');
    } finally {
        if (pendingRelease) pendingRelease();
        await Promise.all([server,testServer,darkServer,pilotServer].map(s => new Promise(r => s.close(r))));
    }
}
start().catch(err => { console.error(err); process.exitCode = 1; });
