'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const v2 = require('../server/streaming/auto-title-v2');
const { createStore } = require('../server/streaming/auto-title-v2-store');

const initial = Date.parse('2026-12-17T09:00:00.000Z');
const start = '2026-12-17 08:55:00';

test('Auto title v2: synthetic post-commit signals, persisted cadence, creator CAS and chapter provenance', async () => {
    const db = globalThis.__ovLiveTestDb;
    const run = (sql,...args) => db.prepare(sql).run(...args);
    const get = (sql,...args) => db.prepare(sql).get(...args);
    for (const [id,name] of [[9100,'title-owner'],[9101,'other-owner']]) {
        await run("INSERT INTO users (id,username,display_name,stream_key) OVERRIDING SYSTEM VALUE VALUES (?,?,?,?)",id,name,name,name.padEnd(32,'k'));
    }
    await run("INSERT INTO managed_streams (id,user_id,title,stream_key) OVERRIDING SYSTEM VALUE VALUES (9200,9100,'Old scene','title-slot')");
    await run("INSERT INTO streams (id,user_id,managed_stream_id,title,protocol,is_live,started_at) OVERRIDING SYSTEM VALUE VALUES (9300,9100,9200,'Old scene','rtmp',1,?)",start);
    let time = initial, count = 0, releases;
    const calls = [];
    const store = createStore({ db,minMs:v2.MIN_MS,freshMs:v2.FRESH_MS });
    assert.equal(await store.saveSettings(9200,9101,{enabled:true},time),null);
    assert.deepEqual(await store.settingsOf(9200,9100,time),{enabled:false,mode:'auto',seed_title:'',keyword:'',instructions:'',next_check_at:null,last_signal:null,history:[]});
    const config = await store.saveSettings(9200,9100,{enabled:true,mode:'auto',seed_title:'Start',keyword:'Forest',instructions:'plain'},time);
    assert.equal(config.keyword,'Forest');
    await run("INSERT INTO stream_title_history (user_id,managed_stream_id,stream_id,title,source) VALUES (9100,9200,9300,'Usual style','streamer')");
    const complete = async (q) => {
        count++;
        calls.push(q);
        if (releases) return await new Promise((resolve) => releases(resolve));
        return { title:`Back to ${q.evidence[0].label}`,evidence:0 };
    };
    const engine = v2.createEngine({ store,complete,now:()=>time });
    const otherEngine = v2.createEngine({store,complete,now:()=>time});
    const evidence = (label, sourceId, kind='frame', confidence='confirmed', category='scene') => ({
        streamId:9300,kind,sourceId,atMs:time,fingerprint:sourceId,label,confidence,category,
    });
    assert.deepEqual(await engine.tick(),[]);
    assert.equal(await engine.noteSignal(evidence('Private https://example.test','bad')),false);
    assert.equal(await engine.noteSignal(evidence('Forest trail','first')),true);
    assert.equal(await engine.noteSignal(evidence('Forest trail','first')),false);
    const attempts = await Promise.all([engine.tick(),otherEngine.tick()]);
    assert.equal(attempts.flat().filter((x)=>x==='changed').length,1);
    assert.equal(count,1);
    assert.equal(calls[0].ownerUserId,9100);
    assert.match(calls[0].idempotencyKey,/^live-title-[a-f0-9-]{36}$/);
    assert.deepEqual(calls[0].evidence,[{category:'scene',label:'Forest trail'}]);
    assert.deepEqual(calls[0].style,['Usual style']);
    assert.equal((await get("SELECT text FROM stream_timeline_events WHERE stream_id=9300 AND kind='title'")).text,'Back to Forest trail');

    time += 60000;
    await engine.noteSignal(evidence('Forest trail','repeat'));
    await engine.noteSignal(evidence('Town square','chapter-one','chapter'));
    assert.equal((await store.settingsOf(9200,9100,time)).next_check_at,new Date(initial+120000).toISOString());
    assert.deepEqual(await engine.tick(),[]);
    assert.equal(await store.nextDue(time),initial+120000,'durable eligibility is independently readable during cooldown');
    time += 60000;
    assert.deepEqual(await engine.tick(),['changed']);
    assert.equal(count,2);
    assert.notEqual(calls[0].idempotencyKey,calls[1].idempotencyKey);
    const newest = await get('SELECT reason,chapter_proposal_source FROM stream_title_history WHERE managed_stream_id=9200 ORDER BY id DESC LIMIT 1');
    assert.deepEqual(newest,{reason:'New scene: Town square',chapter_proposal_source:'chapter-one'});
    time += 480000;
    assert.deepEqual(await engine.tick(),[]);
    assert.equal(count,2,'quiet wall clock cannot spend or churn');
    assert.equal(await store.nextDue(time),null,'quiet recovery does not create a due timer');
    assert.equal(await engine.noteSignal({ ...evidence('Old square','late-source'), atMs: initial + 119999 }),false,
        'late out-of-order evidence may not restore a previous topic after a newer claim');

    await engine.noteSignal(evidence('New game','weak','chat','detected','game'));
    await engine.tick();
    assert.equal(count,2,'chat cannot retitle from a single weak hint');
    await engine.noteSignal(evidence('New game','other','transcript','detected','game'));
    let release;
    let reached;
    const inAI = new Promise((resolve)=>{reached=resolve;});
    releases = (r)=>{release=r;reached();};
    const running = engine.tick();
    await inAI;
    await store.markManualEdit(9200,9100,time);
    await run("UPDATE streams SET title='Creator choice' WHERE id=9300");
    release({title:'Back to New game',evidence:0});
    assert.deepEqual(await running,['superseded']);
    releases = null;
    assert.equal((await get('SELECT title FROM streams WHERE id=9300')).title,'Creator choice');
    assert.equal((await get("SELECT count(*) AS n FROM stream_timeline_events WHERE stream_id=9300 AND kind='title'")).n == 2,true);

    time += 119999;
    await engine.noteSignal(evidence('Different place','fresh'));
    assert.deepEqual(await engine.tick(),[],'creator quiet period and slot minimum survive');
    time++;
    await store.saveSettings(9200,9100,{mode:'lock'},time);
    assert.equal(await engine.noteSignal(evidence('Different place','locked')),false);
    assert.deepEqual(await engine.tick(),[]);
    assert.equal(count,3);
    const settings = await store.settingsOf(9200,9100,time);
    assert.equal(settings.mode,'lock');
    assert.equal(settings.next_check_at,null);
    assert.equal(settings.last_signal.kind,'frame');
    assert.equal(Object.hasOwn(settings.last_signal,'label'),false);
    assert.equal(settings.history[0].reason,'New scene: Town square');

    time += 5000;
    await store.saveSettings(9200,9100,{mode:'auto'},time);
    await engine.noteSignal(evidence('Sunlit valley','fresh-unlock'));
    let lockRelease, reachedLockAI;
    const inLockAI = new Promise((resolve)=>{reachedLockAI=resolve;});
    releases = (r)=>{lockRelease=r;reachedLockAI();};
    const racing = engine.tick();
    await inLockAI;
    await store.saveSettings(9200,9100,{mode:'lock'},time);
    lockRelease({title:'Back to Sunlit valley',evidence:0});
    assert.deepEqual(await racing,['superseded'],'locking during a paid call prevents that write, too');
    assert.equal((await get('SELECT title FROM streams WHERE id=9300')).title,'Creator choice');
});

test('Unavailable/superseded observations do not settle novelty; rollback cannot revive v1', async () => {
    const db = globalThis.__ovLiveTestDb, run = (sql,...a) => db.prepare(sql).run(...a), get = (sql,...a) => db.prepare(sql).get(...a);
    await run("INSERT INTO users (id,username,display_name,stream_key) OVERRIDING SYSTEM VALUE VALUES (9400,'d20-test','D20','unique-owner-test-key')");
    await run("INSERT INTO managed_streams (id,user_id,title,stream_key) OVERRIDING SYSTEM VALUE VALUES (9401,9400,'Old title','unique-slot-test-key')");
    await run("INSERT INTO streams (id,user_id,managed_stream_id,title,protocol,is_live,started_at) OVERRIDING SYSTEM VALUE VALUES (9402,9400,9401,'Old title','rtmp',1,?)",start);
    await run('INSERT INTO stream_auto_title (managed_stream_id,user_id,enabled) VALUES (9401,9400,true)');
    let time = initial;
    const store = createStore({db,minMs:v2.MIN_MS,freshMs:v2.FRESH_MS});
    assert.equal((await store.settingsOf(9401,9400,time)).enabled,false,'v1 opt-in is not v2 opt-in');
    await store.saveSettings(9401,9400,{enabled:true, mode:'auto'},time);
    assert.deepEqual(await get('SELECT enabled,v2_enabled FROM stream_auto_title WHERE managed_stream_id=9401'),{enabled:false,v2_enabled:true},'v2 takes ownership without leaving v1 enabled');
    const attempts = [];
    let intercept;
    const engine = v2.createEngine({store,now:()=>time,complete:async (q)=>{
        attempts.push(q.idempotencyKey);
        if (intercept) return await new Promise(intercept);
        if (attempts.length === 1) throw new Error('ambiguous prior response');
        if (attempts.length === 2) return null;
        if (attempts.length === 3) return { title:'', evidence:-1 };
        return { title:'Back to ' + q.evidence[0].label, evidence:0 };
    } });
    const signal = (id,label='Forest path') => ({streamId:9402,kind:'frame',sourceId:id,atMs:time,category:'scene',confidence:'confirmed',fingerprint:id,label});
    assert.equal(await engine.noteSignal(signal('initial')),true);
    assert.deepEqual(await engine.tick(),['unavailable']);
    assert.deepEqual((await get('SELECT v2_seen FROM stream_auto_title WHERE managed_stream_id=9401')).v2_seen,{});
    time += 120000;
    assert.equal(await engine.noteSignal(signal('initial')),false,'same consumed source cannot buy another attempt');
    assert.deepEqual(await engine.tick(),[]);
    await engine.noteSignal(signal('genuinely-next'));
    assert.deepEqual(await engine.tick(),['unavailable'],'budget refusal/new outage does not settle novelty');
    time += 120000;
    await engine.noteSignal(signal('healthy-after-outage'));
    assert.deepEqual(await engine.tick(),['held'],'healthy deliberate hold settles matching fingerprint, not by guessing title');
    assert.equal((await get('SELECT v2_seen FROM stream_auto_title WHERE managed_stream_id=9401')).v2_seen.scene.decision,'held');
    time += 120000;
    await engine.noteSignal(signal('still-the-same'));
    assert.deepEqual(await engine.tick(),['skipped']);
    assert.equal(attempts.length,3);
    await engine.noteSignal(signal('fresh-change','New beach'));
    assert.deepEqual(await engine.tick(),['changed']);
    assert.equal(new Set(attempts).size,4,'all paid opportunities have different fresh committed evidence, never a retry of one ambiguous outcome');
    const prior = (await get('SELECT v2_seen FROM stream_auto_title WHERE managed_stream_id=9401')).v2_seen;
    assert.equal(prior.scene.decision,'accepted');
    time += 120000;
    await engine.noteSignal(signal('during-lock','Island crossing'));
    let resolveModel, notifyModel;
    const modelEntered = new Promise((resolve)=>{notifyModel=resolve;});
    intercept = (r)=>{resolveModel=r;notifyModel();};
    const inflight = engine.tick();
    await modelEntered;
    await store.saveSettings(9401,9400,{mode:'lock'},time);
    resolveModel({title:'Back to Island crossing',evidence:0});
    assert.deepEqual(await inflight,['superseded']);
    assert.deepEqual((await get('SELECT v2_seen FROM stream_auto_title WHERE managed_stream_id=9401')).v2_seen,prior);
    intercept = null;
    time += 120000;
    await store.saveSettings(9401,9400,{mode:'auto'},time);
    await engine.noteSignal(signal('fresh-after-lock','Island crossing'));
    assert.deepEqual(await engine.tick(),['changed'],'fresh same semantic evidence remains eligible after supersession');
    await store.saveSettings(9401,9400,{mode:'lock'},time);
    const rollback = await require('../server/streaming/auto-title').runFor({id:9402,managed_stream_id:9401},
        {llm:{complete:async()=>assert.fail('legacy scheduler must not execute a v2 locked slot')}});
    assert.equal(rollback,'off');
});

test('oldest qualified work gets the bounded batch; weak-only slots do not starve it', async () => {
    const db = globalThis.__ovLiveTestDb, run = (sql,...a) => db.prepare(sql).run(...a);
    const current = initial + 1200000;
    await run("INSERT INTO users (id,username,display_name,stream_key) OVERRIDING SYSTEM VALUE VALUES (9500,'backlog','Backlog','unique-backlog-owner-key')");
    const store = createStore({db,minMs:v2.MIN_MS,freshMs:v2.FRESH_MS});
    let time = current;
    const engine = v2.createEngine({store,now:()=>time,complete:async()=>({title:'',evidence:-1})});
    for (let i=0; i<26; i++) {
        const slot=9600+i, stream=9700+i;
        await run("INSERT INTO managed_streams (id,user_id,title,stream_key) OVERRIDING SYSTEM VALUE VALUES (?,9500,'Before',?)",slot,'unique-backlog-'+i);
        await run("INSERT INTO streams (id,user_id,managed_stream_id,title,protocol,is_live,started_at) OVERRIDING SYSTEM VALUE VALUES (?,9500,?,'Before','rtmp',1,?)",stream,slot,start);
        await store.saveSettings(slot,9500,{enabled:true},current);
        time = current - 26000 + i * 1000;
        await engine.noteSignal({streamId:stream,kind:'frame',sourceId:'a',atMs:time,category:'scene',
            confidence:i<13 || i===25 ? 'detected' : 'confirmed',fingerprint:'forest',label:'Forest path'});
    }
    await engine.noteSignal({streamId:9725,kind:'transcript',sourceId:'second-kind',atMs:time,category:'scene',
        confidence:'detected',fingerprint:'forest',label:'Forest path'});
    time=current;
    for (let i=0; i<60; i++) {
        await engine.noteSignal({streamId:9725,kind:'frame',sourceId:'fresh-flood-'+i,atMs:time,category:'scene',
            confidence:'detected',fingerprint:'forest',label:'Forest path'});
        await engine.noteSignal({streamId:9713,kind:'chat',sourceId:'weak-'+i,atMs:time,category:'game',
            confidence:'detected',fingerprint:'uncorroborated',label:'Uncorroborated hint'});
    }
    assert.deepEqual(await store.due(time),Array.from({length:12},(_,i)=>9713+i));
    assert.deepEqual(await engine.tick(),Array(12).fill('held'));
    assert.deepEqual(await store.due(time),[9725]);
    assert.deepEqual(await engine.tick(),['held']);
    assert.deepEqual(await store.due(time),[]);
});

test('grounding cannot add unsupported facts, and normalizing evidence does not retain raw signal fields', () => {
    assert.equal(v2.groundedTitle('Back to Forest trail','Forest trail'),'Back to Forest trail');
    assert.equal(v2.groundedTitle('Forest trail with Alicia','Forest trail'),null);
    assert.equal(v2.groundedTitle('Forest trail: 42 trophies','Forest trail'),null);
    const good = v2.safeSignal({streamId:3,kind:'frame',sourceId:'f:1',atMs:initial,category:'scene',confidence:'confirmed',
        fingerprint:'digest-a',label:'A meadow',transcript:'not allowed'},initial);
    assert.equal(Object.hasOwn(good,'transcript'),false);
    assert.equal(v2.safeSignal({ ...good,atMs:initial-480001 },initial),null);
});
test.after(async () => { await globalThis.__ovLiveTestDbClose?.(); });

test('rolling hour counts refused admissions, preserves pending evidence and survives settings changes', async () => {
    const db = globalThis.__ovLiveTestDb;
    const run = (sql,...a) => db.prepare(sql).run(...a);
    const get = (sql,...a) => db.prepare(sql).get(...a);
    await run("INSERT INTO users (id,username,display_name,stream_key) OVERRIDING SYSTEM VALUE VALUES (9800,'cap-owner','Cap owner','unique-cap-owner')");
    await run("INSERT INTO managed_streams (id,user_id,title,stream_key) OVERRIDING SYSTEM VALUE VALUES (9801,9800,'Old title','unique-cap-slot')");
    await run("INSERT INTO streams (id,user_id,managed_stream_id,title,protocol,is_live,started_at) OVERRIDING SYSTEM VALUE VALUES (9802,9800,9801,'Old title','rtmp',1,?)",start);
    let time=initial+7200000, calls=0;
    const first=time, stream=9802, hour=3600000;
    const opts={db,minMs:0,freshMs:v2.FRESH_MS,allowedOwnerIds:[9800]};
    const store=createStore(opts), second=createStore(opts), outsider=createStore({...opts,allowedOwnerIds:[]});
    const complete=async()=>{ calls++; throw Error('refused'); };
    const engine=v2.createEngine({store,now:()=>time,complete});
    const replica=v2.createEngine({store:second,now:()=>time,complete});
    const signal=(sourceId)=>({streamId:stream,kind:'frame',sourceId,atMs:time,category:'scene',
        confidence:'confirmed',fingerprint:'forest',label:'Forest path'});
    await store.saveSettings(9801,9800,{enabled:true},time);
    assert.equal(await outsider.note(signal('not-enrolled')),false);
    for (let i=0;i<29;i++,time+=1000) {
        assert.equal(await engine.noteSignal(signal('cap-'+i)),true);
        assert.equal(await engine.run(stream),'unavailable');
    }
    assert.equal(await engine.noteSignal(signal('cap-29')),true);
    assert.deepEqual((await Promise.all([engine.run(stream),replica.run(stream)])).sort(),['skipped','unavailable']);
    assert.equal(calls,30);
    await store.saveSettings(9801,9800,{enabled:false},time);
    await store.saveSettings(9801,9800,{enabled:true},time);
    time=first+hour-1;
    assert.equal(await engine.noteSignal(signal('deferred')),true);
    assert.deepEqual(await store.due(time),[]);
    assert.equal(await store.nextDue(time),first+hour);
    assert.deepEqual(await outsider.due(time),[]);
    assert.equal(await outsider.nextDue(time),null);
    assert.equal(await engine.run(stream),'skipped');
    assert.equal((await get("SELECT consumed FROM stream_auto_title_signal WHERE stream_id=? AND source_id='deferred'",stream)).consumed,false);
    time++;
    assert.deepEqual(await store.due(time),[stream]);
    assert.equal(await engine.run(stream),'unavailable');
    assert.equal(calls,31);
    await store.prune(time);
    assert.equal(Number((await get('SELECT count(*) AS n FROM stream_auto_title_attempt WHERE stream_id=?',stream)).n),31);
});
