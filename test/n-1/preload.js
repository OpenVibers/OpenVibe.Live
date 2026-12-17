'use strict';
/** Lift the restore drill's read-only guard so the N-1 client can exercise write routes. */
const path = require('path');
const cwd = process.cwd();
const drill = require(path.join(cwd, 'server', 'drill'));
drill.readOnly = (req, res, next) => next();
drill.installGuards();

// The single seeded profile predates reuse. Answer only that Network decision
// in process, with the same trusted subject as the seed and signed test token.
const subject = 'usr_01JZ00000000000000000000D1';
require(path.join(cwd, 'server', 'net', 'network-json'))._setNetwork({
    async json({ path, query }) {
        if (path === '/internal/identity/resolve' && query?.legacy_username === 'n1star') {
            return { network_id: 101, subject_id: subject, current: 'n1star', renamed: false, legacy_link: true };
        }
        throw new Error('No such Network fixture');
    },
});

// A linked test account now reads its Network layout. Model an empty module
// for this subject only; keep the real router, auth, request and response.
const layout = require(path.join(cwd, 'server', 'me', 'routes'));
const create = layout.createLayoutRouter;
layout.createLayoutRouter = () => create({ store: {
    async get(namespace, sid) {
        if (namespace !== 'live.layout' || sid !== subject) throw new Error('No such Network module fixture');
        return null;
    },
} });
