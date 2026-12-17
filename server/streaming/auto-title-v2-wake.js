'use strict';

/** A one-timer nudge, not the durable claim. The health poll can call wake() after missed notifications. */
function createDueWake({ nextDue, run, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, retryMs = 250 }) {
    let timer = null, epoch = 0, retryAfter = 0;
    let dirty = false, reading = false, running = false, stopped = false;

    function cancel() {
        ++epoch;
        if (timer !== null) clearTimer(timer);
        timer = null;
    }

    function wake() {
        if (stopped) return;
        dirty = true;
        if (reading || running) return;
        reading = true;
        void Promise.resolve().then(async () => {
            while (dirty && !running && !stopped) {
                dirty = false;
                const due = await nextDue(now());
                if (dirty || running || stopped) continue;
                cancel();
                if (due == null || !Number.isFinite(due)) continue;
                const when = Math.max(due, retryAfter);
                const token = epoch;
                timer = setTimer(() => {
                    if (stopped || token !== epoch) return;
                    timer = null;
                    if (now() < when) { wake(); return; }
                    running = true;
                    void Promise.resolve().then(run).then((result) => {
                        if (result === undefined) stop(); // the guarded runtime is shutting down
                    }).catch(() => { /* next wake or the health poll tries the admission check again */ })
                        .finally(() => {
                            running = false;
                            retryAfter = now() + retryMs; // an overdue no-op cannot loop in one turn
                            wake();
                        });
                }, Math.max(0, when - now()));
                timer?.unref?.();
            }
        }).catch(() => { /* leave any previously armed timer intact; the poll is the fallback */ })
            .finally(() => { reading = false; if (dirty) wake(); });
    }

    function stop() { stopped = true; dirty = false; cancel(); }
    return { wake, stop };
}
module.exports = { createDueWake };
