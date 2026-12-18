'use strict';
// Task BH: Live MCP discovery, command-line recipes executed on fixtures, and llms agent links.
const assert = require('assert');
const { execFileSync } = require('child_process');
const crawl = require('./security-crawl');

const jq = (selector, body) => JSON.parse(execFileSync('jq', ['-c', selector], { input: body, encoding: 'utf8' }).trim());

const SEED = `(async () => {
    const db = require('./server/db/database');
    await db.initDb();
    await db.createUser({ username: 'livefixture', password_hash: 'x', display_name: 'Live Fixture', email: 'livefixture@example.test', stream_key: null });
    const user = await db.get('SELECT id FROM users WHERE username = ?', ['livefixture']);
    await db.ensureChannel(user.id);
    const channel = await db.getChannelByUserId(user.id);
    const created = await db.createStream({ user_id: user.id, channel_id: channel.id, title: 'CLI Live fixture', protocol: 'webrtc' });
    const streamId = Number(created.lastInsertRowid);
    await db.run("UPDATE streams SET tags = ?, viewer_count = 3, last_heartbeat = ov_now() WHERE id = ?", [JSON.stringify(['fixture', 'music']), streamId]);
    return { userId: Number(user.id), streamId };
})()`;

let failures = 0;
async function check(name, fn) {
    try { await fn(); console.log(`  ✓ ${name}`); }
    catch (e) { failures++; console.log(`  ✗ ${name}\n     ${(e.stack || String(e)).split('\n').slice(0, 8).join('\n     ')}`); }
}

(async () => {
    const tmp = crawl.tempEnv('llms-cli');
    let code = 1;
    try {
        const seeded = await crawl.seed(tmp, SEED, { NODE_ENV: 'test' });
        assert.ok(seeded && seeded.streamId, 'seeded a live stream fixture');
        const srv = await crawl.boot(tmp, { BASE_URL: 'https://openvibe.live' });
        const get = (path, headers = {}) => srv.request('GET', path, { headers, timeoutMs: 8000 });

        await check('MCP card and agent descriptor advertise the network MCP server', async () => {
            const agent = await get('/.well-known/agent.json');
            assert.strictEqual(agent.status, 200);
            const manifest = JSON.parse(agent.text);
            assert.strictEqual(manifest.id, 'live');
            assert.deepStrictEqual(manifest.mcp, { transport: 'streamable-http', url: 'https://openvibe.services/mcp' });

            for (const path of ['/.well-known/mcp.json', '/.well-known/mcp']) {
                const mcp = await get(path);
                assert.strictEqual(mcp.status, 200, path);
                assert.match(mcp.headers['content-type'] || '', /^application\/json/);
                assert.strictEqual(mcp.headers['cache-control'], 'public, max-age=3600');
                const card = JSON.parse(mcp.text);
                assert.strictEqual(card.site, 'openvibe.live');
                assert.ok(card.servers.some((s) => s.url === 'https://openvibe.services/mcp' && s.transport === 'streamable-http'), path);
                assert.strictEqual(card.agentCard, 'https://openvibe.live/.well-known/agent.json');
                assert.strictEqual(card.llms, 'https://openvibe.live/llms.txt');
                assert.strictEqual(card.network_map, 'https://openvibe.network/llms.txt');
            }
        });

        await check('documented CLI recipes run on streams, tags and OpenAPI fixtures plus home Markdown', async () => {
            const streamsRes = await get('/api/streams');
            assert.strictEqual(streamsRes.status, 200, streamsRes.text.slice(0, 200));
            const streams = JSON.parse(streamsRes.text);
            const streamOut = jq('.streams | map({id, title})', streamsRes.text);
            assert.deepStrictEqual(streamOut, streams.streams.map(({ id, title }) => ({ id, title })), 'streams selector matches fixture');
            assert.ok(streamOut.some((s) => s.title === 'CLI Live fixture'));

            const tagsRes = await get('/api/streams/tags');
            assert.strictEqual(tagsRes.status, 200, tagsRes.text.slice(0, 200));
            const tags = JSON.parse(tagsRes.text);
            const tagOut = jq('.tags | map(.tag)', tagsRes.text);
            assert.deepStrictEqual(tagOut, tags.tags.map((t) => t.tag), 'tags selector matches fixture');
            assert.ok(tagOut.includes('fixture'));

            const open = await get('/openapi.json');
            assert.strictEqual(open.status, 200);
            const pathCount = jq('.paths | keys | length', open.text);
            assert.strictEqual(pathCount, Object.keys(JSON.parse(open.text).paths || {}).length, 'OpenAPI selector matches fixture');
            assert.ok(pathCount > 0);

            const md = await get('/', { accept: 'text/markdown' });
            assert.strictEqual(md.status, 200);
            assert.match(md.headers['content-type'] || '', /^text\/markdown/);
            assert.ok(md.text.includes('canonical: "https://openvibe.live/"'), 'home Markdown twin names its canonical');
            assert.ok(md.text.includes('OpenVibe.Live'), 'home Markdown twin answers with the public page');
            const html = await get('/', { accept: 'text/html' });
            assert.strictEqual(html.status, 200);
            assert.match(html.headers['content-type'] || '', /^text\/html/);
        });

        await check('llms.txt has one Command line block, agent links and Optional last; llms-full keeps recipes first', async () => {
            const r = await get('/llms.txt');
            assert.strictEqual(r.status, 200);
            const text = r.text;
            assert.strictEqual((text.match(/## Command line/g) || []).length, 1, 'one Command line section');
            assert.ok(text.includes('curl -fsS "https://openvibe.live/api/streams" | jq \'.streams | map({id, title})\''), 'streams recipe');
            assert.ok(text.includes('curl -fsS "https://openvibe.live/api/streams/tags" | jq \'.tags | map(.tag)\''), 'tags recipe');
            assert.ok(text.includes('curl -fsS "https://openvibe.live/openapi.json" | jq \'.paths | keys | length\''), 'OpenAPI recipe');
            assert.ok(text.includes('curl -fsS -H "Accept: text/markdown" "https://openvibe.live/" | head -20'), 'Markdown recipe');
            assert.ok(text.includes('https://openvibe.live/.well-known/agent.json'), 'agent descriptor linked');
            assert.ok(text.includes('https://openvibe.live/.well-known/mcp.json'), 'MCP card linked');
            assert.ok(text.includes('https://openvibe.live/openapi.json'), 'OpenAPI linked');
            assert.ok(text.includes('https://openvibe.network/agents'), 'network front door linked');
            assert.ok(text.includes('```\n\n## Optional\n'), 'Command line ends before Optional');
            assert.ok(text.includes('\n## Optional\n') && text.lastIndexOf('\n## ') === text.indexOf('\n## Optional\n'), 'Optional remains last');

            const full = await get('/llms-full.txt');
            assert.strictEqual(full.status, 200);
            assert.ok(full.text.length <= 400000, 'within the full-text cap');
            assert.strictEqual((full.text.match(/## Command line/g) || []).length, 1, 'one Command line section in full text');
            assert.ok(full.text.indexOf('## Command line') < full.text.indexOf('## Go live from a browser'), 'recipes come before docs');
            assert.ok(full.text.includes('curl -fsS "https://openvibe.live/api/streams/tags" | jq \'.tags | map(.tag)\''), 'full text carries recipes');
            assert.ok(full.text.includes('https://openvibe.live/docs/whip'), 'docs remain in full text');
        });
        code = failures ? 1 : 0;
    } catch (e) {
        console.log('  ✗ boot', e && e.stack);
    } finally {
        tmp.cleanup();
        console.log(code ? `\n${failures} check(s) failed` : '\nllms cli: all checks passed');
        process.exit(code);
    }
})();
