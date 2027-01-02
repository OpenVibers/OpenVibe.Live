'use strict';
// Production renderer and send path, inert DOM and captured frames only. No live chat.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const {parseHTML} = require('linkedom');
const read = p => fs.readFileSync(path.join(__dirname, '..', 'public', p), 'utf8');
const js = read('js/chat.js'), pop = read('popout-chat.html');
function slice(source, from, to) {
    const a = source.indexOf(from), b = source.indexOf(to, a);
    assert.ok(a !== -1 && b > a, from);
    return source.slice(a, b);
}
const reply = slice(js, 'function _chatActions(', 'function _chatNewQuote(');
const noop = () => {};
test('synthetic !gotti has no Reply; a persisted Gotti row replies to its own id', () => {
    const {document} = parseHTML('<html><body><div id="rows"></div></body></html>');
    const rows = document.getElementById('rows');
    const ctx = vm.createContext({document, window:{ovChatAiMark:{html:()=>''}}, getChatEl:()=>({messages:rows}),
        chatSettings:{}, getChatAvatarHTML:()=>'', chatNameAttrs:()=>'', relayColorFor:()=>null, getRoleColor:()=>'red',
        _chatLightTheme:()=>false, chatPersonLabel:()=> 'Fixture', chatRawUsername:()=> 'fixture', esc:String,
        chatReplySnippet:String, _chatMarkRow:noop, _chatActiveScope:noop, _applyKnownDecor:noop, _fcwAddMessage:noop, queueFullscreenChatEntry:noop});
    vm.runInContext(reply + slice(js, 'function addGottiMessage(', 'function addRichSystemMessage('), ctx);
    for (const id of [undefined, 37]) {
        ctx.addGottiMessage({type:'gotti', message:'GOTTI!', ...(id ? {id} : {})});
        const row = rows.lastElementChild;
        assert.equal(!!row.querySelector('.gotti-card'), true);
        assert.equal(!!row.querySelector('.chat-reply-btn'), !!id, 'only an addressable row offers Reply');
        const out = {message:'answer'}; ctx._chatAttachReply(out,ctx._chatReplyTarget(row),true);
        assert.equal(out.reply_to_id,id); assert.equal(out.message,'answer');
    }
});
const limits = slice(js, 'let _channelChatLimits =', 'function _ttsMaxLen(');
function sender() {
    const {document, Event} = parseHTML(pop);
    const input = document.getElementById('pc-input'), sent = [];
    input.closest('.pc-input-area').querySelector('.chat-tts-toggle')?.classList.add('tts-active');
    // linkedom does not implement the real textarea's reflected maxLength.
    Object.defineProperty(input,'maxLength',{get(){return Number(input.getAttribute('maxlength'));}});
    const ctx = vm.createContext({document, Event, URL, URLSearchParams, window:{}, CHAT_HISTORY_MAX:50, _chatEditing:false, _chatMsgHistory:[],
        _chatHistoryIndex:-1,_chatHistoryDraft:'',chatSettings:{},chatSlowModeCooldownEnd:0,chatStreamId:1,chatMode:'stream',
        normalizeChatAutoDeleteMinutes:()=>0,chatSelfDeletePolicy:{minMinutes:1},messageHitsSlurPolicy:()=>false,WebSocket:{OPEN:1},
        chatWs:{readyState:1,send:s=>sent.push(JSON.parse(s))},_autoResizeTextarea:noop,startSlowModeCooldown:noop,clearChatReply:noop,
        _chatReplyTo:{ref:{kind:'event',id:'chat:2',title:'event'}}});
    vm.runInContext(reply + limits + slice(js,'function sendChat(overrideInput','/* ── Reply-to helpers'),ctx);
    function send() { input.value='answer'; ctx.sendChat(input); return sent.at(-1).message; }
    return {ctx,input,sent,send};
}
test('popout uses the supplied channel limit at the quote boundary (not the initial 500)', () => {
    const {ctx,input,send,sent} = sender(), candidate = 'event — answer';
    assert.equal(input.maxLength,500);
    for (const cap of [candidate.length - 1, candidate.length, 1_000]) {
        ctx.applyChatLimits({max_message_length:cap});
        assert.equal(input.maxLength,cap);
        input.setAttribute('maxlength','500'); // Recreated composer; the channel policy still wins at send.
        assert.equal(send(),cap < candidate.length ? 'answer' : candidate);
        assert.equal(sent.at(-1).reply_ref.id,'chat:2');
    }
    assert.equal(sent.length,3);
});
test('channel popout acquires the policy from the channel read before using lean status polls', async () => {
    const {ctx,input,send} = sender(), calls=[];
    Object.assign(ctx,{pinnedStreamId:5,pinnedSlot:'slot',channelName:'fixture',channelUserId:0,
        fetch:async u => {const url = new URL(u,'https://fixture.invalid'); calls.push(url);
            const channel={username:'fixture',user_id:3};
            if(url.pathname === '/api/streams/channel/fixture/live' && url.searchParams.get('chatLimits') === '1') channel.chat_limits={max_message_length:9};
            return {ok:true,json:async()=>({channel,streams:[{id:5}]})}; }});
    vm.runInContext(slice(pop,'async function fetchLiveState(', '// Decide which stream'),ctx);
    assert.equal((await ctx.fetchLiveState())[0].id,5);
    assert.equal(input.maxLength,9); assert.equal(send(),'answer');
    await ctx.fetchLiveState();
    assert.equal(calls[1].pathname,'/api/streams/channel/fixture/live');
    assert.equal(calls[1].searchParams.has('chatLimits'),false);
    assert.ok(calls.every(x=>x.searchParams.get('stream')==='5' && x.searchParams.get('slot')==='slot'));
});

test('the live status endpoint reads only requested public limits, preserving the pinned stream', async () => {
    const routes = fs.readFileSync(path.join(__dirname,'../server/streaming/routes.js'),'utf8');
    const routePath = '/channel/:username/live', calls = []; let handle, modReads=0, body;
    const ctx = vm.createContext({process:{env:{}},console, optionalAuth:noop, router:{get:(route,...fns)=>{assert.equal(route,routePath); handle=fns[fns.length-1];}},
        db:{getChannelByUsername:async()=>({id:4, user_id:5, username:'fixture'}),getChannelLiveStreams:async(id,opt)=>{calls.push([id,opt.stream,opt.slot]);return [];}},
        moderation:{getChannelModeration:async(id)=>{assert.equal(id,4); modReads++;return {settings:{max_message_length:12,tts_max_length:30,private_value:'never public'},moderator_ids:[17]};}},
        require: () => ({attach:noop, markListed:noop, subjectOf:async()=>null, forChannel:async()=>null}), attachPlaybackOffers:noop, config:{baseUrl:'https://fixture.invalid'}});
    const projection = routes.match(/^function publicChatLimits\([\s\S]*?^\}/m)?.[0] || '';
    vm.runInContext(projection + '\n' + slice(routes,"router.get('/channel/:username/live'",'// ── Get Own Channel'),ctx);
    for(const enabled of [false,true]) {
        await handle({params:{username:'fixture'},query:{slot:'s',stream:'8',...(enabled?{chatLimits:'1'}:{})}},
            {set:noop,vary:noop,json:x=>{body=x;}});
        assert.deepEqual(JSON.parse(JSON.stringify(body.channel.chat_limits ?? null)),enabled?{max_message_length:12,tts_max_length:30}:null);
        assert.equal(modReads,enabled?1:0);
    }
    assert.deepEqual(calls,[[5,8,'s'],[5,8,'s']]);
});
