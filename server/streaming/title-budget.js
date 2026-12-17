'use strict';

/**
 * Generic Live completion is service-budgeted, and AI viewers' quota and
 * credentials are not a title grant. A dedicated provider must enforce current
 * owner quota and first-party, no-retention routing before returning options.
 * The installed default is intentionally dark; callers must not fall back.
 */
async function completionOptions(_ownerUserId) {
    return null;
}

module.exports = { completionOptions };
