'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const src = fs.readFileSync(require.resolve('../public/js/chat.js'), 'utf8');
function section(from, to) {
    const start = src.indexOf(from);
    const end = src.indexOf(to, start + from.length);
    assert.ok(start >= 0 && end > start, `chat.js section: ${from}`);
    return src.slice(start, end);
}

const spoken = [];
const notice = [];
const noop = () => {};
const tab = vm.createContext({
    currentUser: { id: 15, username: 'oldname', display_name: 'OldName' },
    chatSettings: { ttsHearWatching: true, ttsHearOwn: false },
    chatSlurPolicy: {}, CHAT_SELF_DELETE_MINUTES: 5,
    _friendlyNoteNewcomer: noop, _syncOwnTtsLeadership: noop, _updateTranslateHint: noop,
    addRichSystemMessage: (text) => notice.push(text), esc: (s) => s,
    applyChannelEmoteScale: noop, syncSettingsPanelUI: noop, addSystemMessage: noop,
    addChatMessage: noop, _isViewingOwnBroadcastChat: () => false, _isOwnChannelChat: () => false,
    isChatTTSEnabled: () => true, _isTTSEnabledForSource: () => true,
    speakTTS: (text) => spoken.push(text), playTTSAudio: (msg) => spoken.push(msg.message),
});
vm.runInContext(section('let _myChatIdentity', '// ── Cross-tab settings sync')
    + section('function handleChatMessage(', 'function _friendlyOn('), tab);
const msg = (body) => { tab.body = JSON.stringify(body); vm.runInContext('handleChatMessage(JSON.parse(body))', tab); };
const voice = (type, who, message) => msg({ type, sender_key: `user:${who}`, message });

msg({ type: 'auth', authenticated: true, username: 'OldName', core_username: 'oldname', user_id: 15 });
assert.match(notice[0], /Chatting as OldName/);
voice('tts', 'oldname', 'before rename');
msg({ type: 'user-updated', user: { id: 99, username: 'wrong', display_name: 'Wrong' } });
voice('tts', 'oldname', 'after another user update');
msg({ type: 'user-updated', user: { id: 15, username: 'newname', display_name: 'NewName' } });
voice('tts', 'newname', 'own text after rename');
voice('tts-audio', 'newname', 'own audio after rename');
msg({ type: 'tts', username: 'NewName', message: 'own legacy payload after rename' });
voice('tts', 'someone_else', 'another viewer');
assert.deepEqual(spoken, ['another viewer'], 'same open tab mutes its own new sender key, and still plays another viewer');
msg({ type: 'auth', authenticated: true, username: 'NewName', core_username: 'newname', user_id: 15 });
assert.match(notice.at(-1), /Chatting as NewName/);
