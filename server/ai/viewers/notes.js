'use strict';
//
// What the engine tells the director about the room, beside the code that runs the director.
// A fact, not an invitation: the plan (plan-ai-viewers-1219) says a line must exist because of
// a moment, and that the old note - that a reaction would be welcome when the screen changes -
// was talk without a reason. A scene change is still a moment, so the director is told what
// changed; it is not invited to fill the silence.
function sceneNote(sceneChanged, hasIntents) {
    if (!sceneChanged || hasIntents) return '';
    return '\n\nNote: what is on screen just changed.';
}

module.exports = { sceneNote };
