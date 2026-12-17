'use strict';

/**
 * Reserved for an optional model-backed, on-demand suggestions adapter.
 * Scheduled titles use the existing Auto Title AI completion instead.
 * The installed suggestions route ranks grounded history and live facts
 * without consuming a model call.
 */
async function completionOptions(_ownerUserId) {
    return null;
}

module.exports = { completionOptions };
