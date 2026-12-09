'use strict';
/**
 * A channel's points icon (the streamer's own pick, plan AD.43 C: "people choose icons for their own controls …
 * stored per channel, rendered by data-ov-icon"). The dashboard's field is openvibe-shared's icon picker, so a new
 * value is an OpenVibe glyph name ("coin", "gem", "star"); channels saved before 12-08 hold a Font Awesome class
 * ("fa-coins"), which ov-glyphs.js still draws through its Font Awesome map, so both are kept as they are.
 */
const glyphs = require('openvibe-shared/glyphs');

const NAMES = new Set(Array.isArray(glyphs.NAMES) ? glyphs.NAMES : Object.keys(glyphs.NAMES || {}));
const LEGACY = /^fa-[a-z0-9-]{1,60}$/;

/** The icon to store, or null when it is neither a known glyph nor an older Font Awesome class. */
function pointsIconOf(value) {
    const v = String(value == null ? '' : value).trim();
    if (NAMES.has(v)) return v;
    if (LEGACY.test(v)) return v;
    return null;
}

module.exports = { pointsIconOf };
