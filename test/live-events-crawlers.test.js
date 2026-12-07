'use strict';
// A crawler that renders a page is told at once that the go-live feed has nothing for it; a person still gets the feed.
const assert = require('assert');
const http = require('http');
const liveEvents = require('../server/streaming/live-events');

const CRAWLERS = [
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Googlebot/2.1; +http://www.google.com/bot.html) Chrome/156.0.0.0 Safari/537.36',
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/116.0.1938.76 Safari/537.36',
    'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)',
];
const PERSON = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';

const server = http.createServer((req, res) => liveEvents.subscribe(req, res));
const open = (port, ua) => new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/live-events', headers: { 'user-agent': ua } }, (res) => {
        let ended = false;
        res.on('end', () => { ended = true; });
        res.on('error', () => {});
        res.resume();
        setTimeout(() => { resolve({ status: res.statusCode, type: res.headers['content-type'], ended }); req.destroy(); }, 150);
    });
    req.on('error', reject);
});

server.listen(0, '127.0.0.1', async () => {
    const { port } = server.address();
    try {
        for (const ua of CRAWLERS) {
            const r = await open(port, ua);
            assert.deepStrictEqual([r.status, r.ended], [204, true], 'a crawler is not kept waiting');
        }
        assert.strictEqual(liveEvents.clientCount(), 0, 'no crawler is counted as somebody watching');
        const person = await open(port, PERSON);
        assert.deepStrictEqual([person.status, person.ended], [200, false], 'a person keeps the feed open');
        assert.match(person.type, /^text\/event-stream/);
        console.log('live-events: crawlers get 204, people the feed');
    } catch (err) {
        console.error(err);
        process.exitCode = 1;
    } finally {
        server.close();
        setTimeout(() => process.exit(process.exitCode || 0), 50);
    }
});
