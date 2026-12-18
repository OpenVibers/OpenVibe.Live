'use strict';

// Required first by each audited test. This runs inside the normal test entry (and
// after Shared's tracer, if enabled), never as a privileged Node startup preload.
if (process.env.OV_LIVE_TEST_NO_DB === '1') {
    for (const key of ['__ovLiveTestDb', '__ovLiveTestDbClose', '__ovLiveDdl']) {
        const refuse = () => {
            process.exitCode = 1; // even an application catch must not turn this run green
            throw new Error(`No-DB test touched ${key}; rerun without --fast and re-audit the test`);
        };
        Object.defineProperty(globalThis, key, { get: refuse, set: refuse });
    }
}
