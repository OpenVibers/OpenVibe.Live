/**
 * ov-odometer.js — numbers that roll to their new value instead of snapping to it.
 *
 * Live counters that change under you are easy to miss and easy to distrust: a number that was
 * 41 and is now 42 looks identical to a number nobody updated. Rolling the digit makes the change
 * impossible to miss and tells you which way it moved, without a flash or a colour change that
 * pulls the eye away from whatever you were reading.
 *
 * Each digit is a vertical strip of 0-9 translated to show one of them, so only the digits that
 * actually changed move — 1,299 → 1,300 rolls three digits and leaves the leading 1 alone. Commas
 * and suffixes are plain cells that never animate.
 *
 *   OVNum.mount(el, value)   — render (no animation the first time)
 *   OVNum.set(el, value)     — roll to a new value
 *
 * The strips exist only while a number rolls: at rest it is plain text, and a change nobody can see
 * (off screen, a hidden tab, a closed board) is plain text too. A strip is as wide as the digit it
 * shows (the widest of 0-9 in tabular figures, which is every digit), so text and strips line up and
 * nothing moves when one becomes the other.
 */
(function () {
    'use strict';
    if (typeof window === 'undefined' || window.OVNum) return;

    // --ovnum-h is the height of one digit cell. It has to clear the font's ascenders and descenders, or the clipping
    // window shaves the tops off the numerals: 1em is the em square, not the line box, and digits overflow it. At rest
    // a number is text on its own line height (a page may set one, the home does), and the strips and cells take that
    // height (1lh), so text and strips are the same box. (Comments here, not in the CSS: those would be sent.)
    const CSS = `
.ovnum{--ovnum-h:1.25em;display:inline-flex;align-items:center;line-height:var(--ovnum-h);font-variant-numeric:tabular-nums}
@supports (height:1lh){.ovnum-digit,.ovnum-cell{--ovnum-h:1lh}}
.ovnum-cell{display:inline-block;line-height:var(--ovnum-h)}
.ovnum-digit,.ovnum-cell{-webkit-user-select:none;user-select:none}
.ovnum-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;border:0}
.ovnum-digit{display:inline-block;overflow:hidden;height:var(--ovnum-h);position:relative}
.ovnum-track{display:block;transition:transform var(--ovnum-dur,.62s) cubic-bezier(.22,1,.28,1)}
.ovnum-still .ovnum-track{transition:none}
.ovnum-track span{display:block;height:var(--ovnum-h);line-height:var(--ovnum-h);text-align:center}
.ovnum.is-up .ovnum-digit.changed{animation:ovnumUp .62s ease-out}
.ovnum.is-down .ovnum-digit.changed{animation:ovnumDown .62s ease-out}
@keyframes ovnumUp{0%{filter:none}35%{filter:brightness(1.55)}100%{filter:none}}
@keyframes ovnumDown{0%{filter:none}35%{filter:brightness(.72)}100%{filter:none}}
`;

    function ensure() {
        if (document.getElementById('ovnum-css')) return;
        const st = document.createElement('style'); st.id = 'ovnum-css'; st.textContent = CSS;
        document.head.appendChild(st);
    }

    /** 12345 → "12,345"; big numbers keep the compact form the rest of the site uses. */
    function format(n) {
        n = Number(n) || 0;
        if (n >= 1_000_000) return (n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, '') + 'M';
        if (n >= 100_000) return Math.round(n / 1000) + 'k';
        return n.toLocaleString('en-US');
    }
    const shapeOf = (text) => text.replace(/\d/g, '#');

    // Whether each number is on screen. A number nobody can see changes as plain text: rolling it would build its
    // strips for nothing. Unknown (not reported yet) counts as unseen; without IntersectionObserver, as seen.
    const seen = new WeakMap();
    const io = typeof IntersectionObserver === 'function'
        ? new IntersectionObserver((entries) => entries.forEach(e => seen.set(e.target, e.isIntersecting)))
        : null;
    const canSee = (el) => !document.hidden && (!io || seen.get(el) === true);

    // At rest a number is its text and nothing else: one text node, where the strips were about 60 elements
    // (12-29: 1,488 of the hero's 2,067 elements were the stat board, most of them strips of digits nobody saw move).
    function rest(el, text) {
        if (el.firstElementChild || el.textContent !== text) el.textContent = text;
        delete el.dataset.shape;
    }

    const TRACK = [...'0123456789'].map(d => `<span>${d}</span>`).join('');
    /**
     * The strips for `from`, standing still on its digits (what a roll starts from), and the number `text` itself for
     * screen readers, copy and search: the strips hold every digit 0-9 and read as "0123456789" for each one (11-09), so
     * they are hidden from them. `from` is format()'s: digits, "," "." "k" "M" only, so it is safe as markup.
     */
    function build(el, from, text) {
        el.innerHTML = '<span class="ovnum-sr"></span>' + [...from].map(ch => (/\d/.test(ch)
            ? `<span class="ovnum-digit" aria-hidden="true" data-v="${ch}"><span class="ovnum-track" style="transform:translateY(calc(${-ch} * var(--ovnum-h)))">${TRACK}</span></span>`
            : `<span class="ovnum-cell" aria-hidden="true">${ch}</span>`)).join('');
        el.firstChild.textContent = text;
        el.dataset.shape = shapeOf(from);
    }

    /** Roll the built strips to `text` (same shape): only the digits that changed move. */
    function roll(el, text) {
        const sr = el.querySelector(':scope > .ovnum-sr');
        if (sr) sr.textContent = text;
        const want = text.replace(/\D/g, '');
        el.querySelectorAll('.ovnum-digit').forEach((d, i) => {
            d.classList.toggle('changed', d.dataset.v !== want[i]);
            d.firstElementChild.style.transform = `translateY(calc(${-want[i]} * var(--ovnum-h)))`;
            d.dataset.v = want[i];
        });
    }

    const ROLL_MS = 700;   // the .62 s transition and its flash, with a little to spare
    const rolls = new WeakMap();

    function apply(el, value, animate) {
        if (!el) return;
        ensure();
        el.classList.add('ovnum');
        if (io && !seen.has(el)) { seen.set(el, false); io.observe(el); }
        const prev = el.dataset.n === undefined ? null : Number(el.dataset.n);
        const next = Number(value) || 0;
        const text = format(next);
        const from = prev === null ? null : format(prev);
        el.dataset.n = String(next);
        const token = (rolls.get(el) || 0) + 1;
        rolls.set(el, token);
        // A jump, a number nobody can see, or one whose shape changes (999 → 1,000: nothing to roll from) is text.
        if (!animate || from === null || from === text || shapeOf(from) !== shapeOf(text) || !canSee(el)) {
            el.classList.remove('is-up', 'is-down');
            return rest(el, text);
        }
        el.classList.toggle('is-up', next > prev);
        el.classList.toggle('is-down', next < prev);
        // Still this roll: no newer value, and the number was not taken over meanwhile (the board's "—" for unavailable).
        const mine = () => rolls.get(el) === token && el.dataset.n === String(next);
        const go = () => { if (mine()) { el.classList.remove('ovnum-still'); roll(el, text); } };
        if (el.dataset.shape === shapeOf(text)) go();
        else {
            // Built standing on the old value, and rolled once that has been styled (two frames), so it moves from it.
            build(el, from, text);
            el.classList.add('ovnum-still');
            requestAnimationFrame(() => requestAnimationFrame(go));
        }
        // The roll is over: back to plain text, the same width (the strips are as wide as the digits they show).
        setTimeout(() => {
            if (!mine()) return;
            el.classList.remove('is-up', 'is-down');
            rest(el, text);
        }, ROLL_MS + 40);
    }

    window.OVNum = {
        mount: (el, v) => apply(el, v, false),
        set: (el, v) => apply(el, v, true),
        format,
    };
})();
