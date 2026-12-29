/**
 * OpenVibe.Live — Cosmetics System
 * Global cosmetic items (name effects, particles, hats, voices), equipped globally for chat/overlay.
 *
 * Who owns them (ADR-054 §8): OpenVibe.Inventory, since 2026-10-09. They are live.* items issued by service:live with
 * Live's item ids as aliases; this module reads and writes them through ./inventory-client.js, acting for the person
 * with Live's own token. Live keeps only the catalog below (its renderers: CSS classes, particle glyphs, hats, speech
 * presets). Live's old user_cosmetics / user_equipped / user_equipped_tag are read by nothing (test/cosmetics-tables-gone).
 * (The openvibe-quest game-item bridge, activate/return-to-game and its internal unlock route, was deleted with
 * X-Internal-Key in plan T2: the quest game no longer runs anywhere.)
 */
const inventory = require('./inventory-client');

// ── A membership's looks (the owner's 12-07 §10: Plus and Pro include "look (colors/marks/emotes)") ──
// While a person is a member, every look up to their plan's tier is theirs to wear: Plus up to tier 2, Pro up to tier 4,
// never a one-of-a-kind item. Wearing one grants it as an Inventory lease that ends with the membership (Inventory
// migration 0010), so it goes when the membership does unless they buy it. Read from Billing's entitlements, a minute
// a person; unreadable is no membership.
const MEMBER_TIER = { plus: 2, pro: 4 };
const memberCache = new Map();
async function membershipOf(userId) {
    const hit = memberCache.get(userId);
    if (hit && Date.now() - hit.at < 60_000) return hit.value;
    let value = null;
    try {
        const subject = await require('../auth/identity-sync').subjectOf(userId);
        if (subject) {
            const out = await require('./billing-client').api.entitlements(subject);
            const m = (out && out.entitlements || []).find((e) => e.kind === 'membership' && e.active !== false);
            if (m && MEMBER_TIER[String(m.scope)] && m.expires_at && Date.parse(m.expires_at) > Date.now()) value = { plan: String(m.scope), expiresAt: new Date(Date.parse(m.expires_at)).toISOString() };
        }
    } catch { value = null; }
    if (memberCache.size > 5000) memberCache.clear();
    memberCache.set(userId, { value, at: Date.now() });
    return value;
}
/** Does this membership include this look? */
const includes = (member, cosmetic) => Boolean(member && cosmetic && !cosmetic.exclusive && Number(cosmetic.tier) <= MEMBER_TIER[member.plan]);

const KIND = { name_effect: 'live.name_effect', particle: 'live.particle', hat: 'live.hat', voice: 'live.voice' };
/** An Inventory outage in a read: nothing, never an error in chat. */
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;   // a Network subject id, as inventory.subjectOf accepts
const quietly = async (fn, fallback) => { try { return await fn(); } catch (err) { if (!(err instanceof inventory.InventoryUnavailable)) console.warn(`[Cosmetics] ${err.message}`); return fallback; } };
/** An Inventory refusal or outage in a write: the error the routes already show. */
const writeError = (err) => ({ error: err instanceof inventory.InventoryUnavailable ? 'Cosmetics are briefly unavailable; try again in a moment' : (err.message || 'Refused') });

// ── Cosmetic Catalog (defines all cosmetics and their CSS/rendering data) ───
const COSMETICS = {
    // ── Name Effects ─────────────────────────────────────
    fx_rainbow:  { name: 'Rainbow Name',  emoji: '🌈', category: 'name_effect', tier: 1, cssClass: 'name-fx-rainbow',  desc: 'Rainbow cycling colors' },
    fx_fire:     { name: 'Fire Name',     emoji: '🔥', category: 'name_effect', tier: 1, cssClass: 'name-fx-fire',     desc: 'Blazing flames' },
    fx_ice:      { name: 'Ice Name',      emoji: '❄️', category: 'name_effect', tier: 1, cssClass: 'name-fx-ice',      desc: 'Frosty glow' },
    fx_golden:   { name: 'Golden Name',   emoji: '👑', category: 'name_effect', tier: 2, cssClass: 'name-fx-golden',   desc: 'Golden shine' },
    fx_neon:     { name: 'Neon Name',     emoji: '💡', category: 'name_effect', tier: 2, cssClass: 'name-fx-neon',     desc: 'Neon pulse' },
    fx_galaxy:   { name: 'Galaxy Name',   emoji: '🌌', category: 'name_effect', tier: 3, cssClass: 'name-fx-galaxy',   desc: 'Cosmic swirl' },
    fx_void:     { name: 'Void Name',     emoji: '🕳️', category: 'name_effect', tier: 4, cssClass: 'name-fx-void',    desc: 'Warps spacetime' },
    // RS-Companion legacy name effects
    fx_toxic:    { name: 'Toxic Name',    emoji: '☠️', category: 'name_effect', tier: 1, cssClass: 'name-fx-toxic',    desc: 'Toxic drip' },
    fx_blood:    { name: 'Blood Name',    emoji: '🩸', category: 'name_effect', tier: 3, cssClass: 'name-fx-blood',    desc: 'Dripping blood' },
    fx_shadow:   { name: 'Shadow Name',   emoji: '🌑', category: 'name_effect', tier: 3, cssClass: 'name-fx-shadow',   desc: 'Dark shadow' },
    fx_glitch:   { name: 'Glitch Name',   emoji: '📟', category: 'name_effect', tier: 3, cssClass: 'name-fx-glitch',   desc: 'Digital glitch' },
    fx_hologram: { name: 'Hologram Name', emoji: '🔮', category: 'name_effect', tier: 4, cssClass: 'name-fx-hologram', desc: 'Holographic shimmer' },
    fx_divine:   { name: 'Divine Name',   emoji: '✝️', category: 'name_effect', tier: 5, cssClass: 'name-fx-divine',   desc: 'Divine radiance' },
    // One of a kind (2026-10-22, the owner's gift to his friend Josh, "Josh Vegas" since they were kids), with its set
    // (px_vegas, hat_vegas, voice_vegas): granted to their one holder, never listed in the catalog nor earnable.
    fx_vegas:    { name: 'Josh Vegas',    emoji: '🎰', category: 'name_effect', tier: 6, cssClass: 'name-fx-vegas',    desc: 'Slot reels and casino lights', exclusive: true },
    // 2fat's set (2026-10-23, the owner's ask; px_twofat, hat_twofat, voice_twofat): the old classic bangers, back.
    fx_twofat:   { name: '2fat Bass Drop', emoji: '🔊', category: 'name_effect', tier: 6, cssClass: 'name-fx-twofat',   desc: 'A bass drop and a dancing equalizer', exclusive: true },

    // ── Particle Effects ─────────────────────────────────
    px_sparkle:  { name: 'Sparkle',       emoji: '✨', category: 'particle', tier: 1, cssClass: 'px-sparkle',  chars: '✦✧⋆',    desc: 'Sparkle particles' },
    px_hearts:   { name: 'Hearts',        emoji: '💖', category: 'particle', tier: 1, cssClass: 'px-hearts',   chars: '♥♡❤',    desc: 'Heart particles' },
    px_flames:   { name: 'Flames',        emoji: '🔥', category: 'particle', tier: 2, cssClass: 'px-flames',   chars: '🔥🔸⚡',  desc: 'Flame embers' },
    px_stars:    { name: 'Stars',         emoji: '⭐', category: 'particle', tier: 2, cssClass: 'px-stars',    chars: '★☆✩',    desc: 'Orbiting stars' },
    px_void:     { name: 'Void',          emoji: '🕳️', category: 'particle', tier: 3, cssClass: 'px-void',    chars: '◉◎⊙',    desc: 'Dark matter' },
    px_vegas:    { name: 'Josh Vegas Chips', emoji: '🎲', category: 'particle', tier: 6, cssClass: 'px-vegas', chars: '♠♥♦♣🎲🪙💰', desc: 'Cards, dice and coins', exclusive: true },
    px_twofat:   { name: '2fat Bangers', emoji: '💿', category: 'particle', tier: 6, cssClass: 'px-twofat', chars: '🎵🎶💿📼🔊', desc: 'Notes, a CD and a tape', exclusive: true },

    // ── Hats ─────────────────────────────────────────────
    hat_basic_cap:  { name: 'Basic Cap',    emoji: '🧢', category: 'hat', tier: 1, hatChar: '🧢', desc: 'Simple cap' },
    hat_cowboy:     { name: 'Cowboy Hat',   emoji: '🤠', category: 'hat', tier: 2, hatChar: '🤠', desc: 'Yeehaw' },
    hat_wizard:     { name: 'Wizard Hat',   emoji: '🧙', category: 'hat', tier: 3, hatChar: '🧙', animated: 'float',  desc: 'Magical' },
    hat_crown:      { name: 'Royal Crown',  emoji: '👑', category: 'hat', tier: 4, hatChar: '👑', animated: 'pulse',  desc: 'Royalty' },
    hat_halo:       { name: 'Halo',         emoji: '😇', category: 'hat', tier: 5, hatChar: '😇', animated: 'float',  desc: 'Angelic' },
    hat_void_crown: { name: 'Void Crown',   emoji: '🕳️', category: 'hat', tier: 6, hatChar: '🕳️', animated: 'warp', desc: 'From the dungeon depths' },
    hat_vegas:      { name: 'Josh Vegas Top Hat', emoji: '🎩', category: 'hat', tier: 6, hatChar: '🎩', animated: 'float', desc: 'The showman on the Strip', exclusive: true },
    hat_twofat:     { name: '2fat Boombox', emoji: '📻', category: 'hat', tier: 6, hatChar: '📻', animated: 'pulse', desc: 'The old classic bangers, back on the air', exclusive: true },

    // ── Voices (TTS style — cosmetic, actual TTS is client-side SpeechSynthesis) ──
    voice_default:  { name: 'Default Voice',  emoji: '🔊', category: 'voice', tier: 0, desc: 'Standard TTS' },
    voice_deep:     { name: 'Deep Voice',     emoji: '🎵', category: 'voice', tier: 1, pitch: 0.6, rate: 0.9, desc: 'Low and rumbly' },
    voice_chipmunk: { name: 'Chipmunk Voice', emoji: '🐿️', category: 'voice', tier: 1, pitch: 1.8, rate: 1.3, desc: 'Squeaky and fast' },
    voice_robot:    { name: 'Robot Voice',    emoji: '🤖', category: 'voice', tier: 2, pitch: 0.8, rate: 1.0, desc: 'Monotone machine' },
    voice_whisper:  { name: 'Whisper Voice',  emoji: '🤫', category: 'voice', tier: 2, pitch: 1.1, rate: 0.7, desc: 'Quiet and eerie' },
    voice_demon:    { name: 'Demon Voice',    emoji: '😈', category: 'voice', tier: 3, pitch: 0.3, rate: 0.6, desc: 'From the underworld' },

    // ── RS-Companion Legacy Voices ───────────────────────
    gary:               { name: 'Gary',              emoji: '🔊', category: 'voice', tier: 1, pitch: 1.0, rate: 1.0,  desc: 'Standard voice' },
    brenda:             { name: 'Brenda',            emoji: '👩', category: 'voice', tier: 1, pitch: 1.2, rate: 1.0,  desc: 'Friendly female' },
    chadbot:            { name: 'ChadBot',           emoji: '💪', category: 'voice', tier: 1, pitch: 0.5, rate: 0.8,  desc: 'Deep bro voice' },
    karen:              { name: 'Karen',             emoji: '💅', category: 'voice', tier: 1, pitch: 1.3, rate: 1.1,  desc: 'Manager-seeking' },
    squeakmaster:       { name: 'SqueakMaster',      emoji: '🐭', category: 'voice', tier: 1, pitch: 1.9, rate: 1.4,  desc: 'Ultra-squeaky' },
    bigchungus:         { name: 'BigChungus',        emoji: '🐰', category: 'voice', tier: 1, pitch: 0.3, rate: 0.7,  desc: 'Absolute unit' },
    tweaker:            { name: 'Tweaker',           emoji: '⚡', category: 'voice', tier: 1, pitch: 1.4, rate: 1.8,  desc: 'Fast & nervous' },
    grandpa:            { name: 'Grandpa',           emoji: '👴', category: 'voice', tier: 1, pitch: 0.7, rate: 0.7,  desc: 'Old & wise' },
    crackhead:          { name: 'CrackheadCarl',     emoji: '💊', category: 'voice', tier: 2, pitch: 1.5, rate: 1.6,  desc: 'Manic energy' },
    ghostgirl:          { name: 'GhostGirl',         emoji: '👻', category: 'voice', tier: 2, pitch: 1.6, rate: 0.8,  desc: 'Eerie whisper' },
    robotoverlord:      { name: 'RobotOverlord',     emoji: '🤖', category: 'voice', tier: 2, pitch: 0.4, rate: 0.9,  desc: 'Machine overlord' },
    sassybitch:         { name: 'SassyBitch',        emoji: '💁', category: 'voice', tier: 2, pitch: 1.3, rate: 1.2,  desc: 'Sassy attitude' },
    demon:              { name: 'Demon (Legacy)',    emoji: '👹', category: 'voice', tier: 2, pitch: 0.2, rate: 0.5,  desc: 'Demonic (espeak)' },
    helium:             { name: 'Helium',            emoji: '🎈', category: 'voice', tier: 1, pitch: 2.0, rate: 1.5,  desc: 'Squeaky helium' },
    britbong:           { name: 'BritBong',          emoji: '🇬🇧', category: 'voice', tier: 1, pitch: 1.0, rate: 0.9,  desc: 'British accent' },
    yeehaw:             { name: 'YeeHaw',            emoji: '🤠', category: 'voice', tier: 1, pitch: 0.8, rate: 0.9,  desc: 'Southern drawl' },
    nyc:                { name: 'NYC',               emoji: '🗽', category: 'voice', tier: 1, pitch: 1.1, rate: 1.3,  desc: 'New York accent' },
    french:             { name: 'French',            emoji: '🇫🇷', category: 'voice', tier: 1, pitch: 1.1, rate: 0.8,  desc: 'French accent' },
    chatterbox:         { name: 'Chatterbox',        emoji: '💬', category: 'voice', tier: 3, pitch: 1.2, rate: 1.4,  desc: 'Achievement voice' },
    fisherman:          { name: 'Fisherman',         emoji: '🎣', category: 'voice', tier: 3, pitch: 0.9, rate: 0.85, desc: 'Achievement voice' },
    gc_smooth_operator: { name: 'Smooth Operator',   emoji: '🎤', category: 'voice', tier: 3, pitch: 0.9, rate: 0.95, desc: 'Google Cloud' },
    gc_silicon_sally:   { name: 'Silicon Sally',     emoji: '🎤', category: 'voice', tier: 3, pitch: 1.2, rate: 1.0,  desc: 'Google Cloud' },
    gc_brit_butler:     { name: 'British Butler',    emoji: '🎤', category: 'voice', tier: 3, pitch: 0.85, rate: 0.9, desc: 'Google Cloud' },
    gc_lady_london:     { name: 'Lady London',       emoji: '🎤', category: 'voice', tier: 3, pitch: 1.15, rate: 0.95,desc: 'Google Cloud' },
    gc_mumbai_mike:     { name: 'Mumbai Mike',       emoji: '🎤', category: 'voice', tier: 3, pitch: 1.0, rate: 1.05, desc: 'Google Cloud' },
    gc_down_under:      { name: 'Down Under',        emoji: '🎤', category: 'voice', tier: 3, pitch: 0.95, rate: 1.0, desc: 'Google Cloud' },
    gc_sheila:          { name: 'Sheila',            emoji: '🎤', category: 'voice', tier: 3, pitch: 1.25, rate: 1.05,desc: 'Google Cloud' },
    gc_studio_f:        { name: 'Studio Female',     emoji: '🎙️', category: 'voice', tier: 4, pitch: 1.1, rate: 0.9,  desc: 'Google Studio' },
    gc_studio_m:        { name: 'Studio Male',       emoji: '🎙️', category: 'voice', tier: 4, pitch: 0.85, rate: 0.9, desc: 'Google Studio' },
    pl_joanna_std:      { name: 'Joanna',            emoji: '🎤', category: 'voice', tier: 3, pitch: 1.1, rate: 1.0,  desc: 'Amazon Polly' },
    pl_matthew_std:     { name: 'Matthew',           emoji: '🎤', category: 'voice', tier: 3, pitch: 0.9, rate: 1.0,  desc: 'Amazon Polly' },
    pl_amy_std:         { name: 'Amy',               emoji: '🎤', category: 'voice', tier: 3, pitch: 1.15, rate: 1.0, desc: 'Amazon Polly' },
    pl_brian_std:       { name: 'Brian',             emoji: '🎤', category: 'voice', tier: 3, pitch: 0.85, rate: 0.95,desc: 'Amazon Polly' },
    pl_olivia_std:      { name: 'Olivia',            emoji: '🎤', category: 'voice', tier: 3, pitch: 1.2, rate: 1.0,  desc: 'Amazon Polly' },
    pl_danielle_long:   { name: 'Danielle',          emoji: '🎤', category: 'voice', tier: 4, pitch: 1.1, rate: 0.85, desc: 'Polly Long-form' },
    pl_gregory_long:    { name: 'Gregory',           emoji: '🎤', category: 'voice', tier: 4, pitch: 0.8, rate: 0.85, desc: 'Polly Long-form' },
    pl_gregory_neural:  { name: 'Gregory Neural',    emoji: '🧠', category: 'voice', tier: 4, pitch: 0.85, rate: 0.9, desc: 'Polly Neural' },
    pl_ruth_long:       { name: 'Ruth',              emoji: '🎤', category: 'voice', tier: 4, pitch: 1.0, rate: 0.85, desc: 'Polly Long-form' },
    pl_arthur_neural:   { name: 'Arthur Neural',     emoji: '🧠', category: 'voice', tier: 5, pitch: 0.9, rate: 0.85, desc: 'Polly Neural' },
    vs_mine_dwarf_lord: { name: 'Dwarf Lord',        emoji: '⛏️', category: 'voice', tier: 5, pitch: 0.5, rate: 0.7,  desc: 'Skill mastery' },
    // Every other voice OpenVibe.Chat's TTS engine speaks (2026-10-22: 42 of them were unlisted, so nobody could equip
    // them): espeak characters, Google Cloud WaveNet, Neural2 and Journey voices, Amazon Polly neural and generative ones.
    neckbeard:           { name: 'Neckbeard 9000', emoji: '🧔', category: 'voice', tier: 2, pitch: 1.0, rate: 1.0, desc: 'Speech synth' },
    crybaby:             { name: 'Cry Baby', emoji: '😭', category: 'voice', tier: 2, pitch: 1.0, rate: 1.0, desc: 'Speech synth' },
    scotsman:            { name: 'McScreamy', emoji: '🏴', category: 'voice', tier: 2, pitch: 1.0, rate: 1.0, desc: 'Speech synth' },
    alien:               { name: 'Zorp', emoji: '👽', category: 'voice', tier: 2, pitch: 1.0, rate: 1.0, desc: 'Speech synth' },
    gigachad:            { name: 'Giga Chad', emoji: '🏋️', category: 'voice', tier: 3, pitch: 1.0, rate: 1.0, desc: 'Speech synth' },
    uwu:                 { name: 'Uw U Bot', emoji: '🌸', category: 'voice', tier: 3, pitch: 1.0, rate: 1.0, desc: 'Speech synth' },
    german:              { name: 'Hans Get Ze Flammenwerfer', emoji: '🇩🇪', category: 'voice', tier: 2, pitch: 1.0, rate: 1.0, desc: 'Speech synth' },
    russian:             { name: 'Comrade Bot', emoji: '🇷🇺', category: 'voice', tier: 2, pitch: 1.0, rate: 1.0, desc: 'Speech synth' },
    japanese:            { name: 'Senpai Notice', emoji: '🇯🇵', category: 'voice', tier: 3, pitch: 1.0, rate: 1.0, desc: 'Speech synth' },
    slowmo:              { name: 'Slow Mo Dave', emoji: '🐌', category: 'voice', tier: 3, pitch: 1.0, rate: 1.0, desc: 'Speech synth' },
    glitch:              { name: 'Glitch Fiend', emoji: '📟', category: 'voice', tier: 3, pitch: 1.0, rate: 1.0, desc: 'Speech synth' },
    void:                { name: 'Void Screamer', emoji: '🕳️', category: 'voice', tier: 4, pitch: 1.0, rate: 1.0, desc: 'Speech synth' },
    ascended:            { name: 'Ascended', emoji: '✨', category: 'voice', tier: 4, pitch: 1.0, rate: 1.0, desc: 'Speech synth' },
    omega:               { name: 'OMEGA', emoji: '🔴', category: 'voice', tier: 5, pitch: 1.0, rate: 1.0, desc: 'Speech synth' },
    warlord:             { name: 'War Lord', emoji: '⚔️', category: 'voice', tier: 3, pitch: 1.0, rate: 1.0, desc: 'Speech synth' },
    degenking:           { name: 'Degen King', emoji: '👑', category: 'voice', tier: 3, pitch: 1.0, rate: 1.0, desc: 'Speech synth' },
    coinlord:            { name: 'Coin Lord', emoji: '💰', category: 'voice', tier: 3, pitch: 1.0, rate: 1.0, desc: 'Speech synth' },
    gc_news_anchor:      { name: 'News Anchor', emoji: '🎤', category: 'voice', tier: 3, pitch: 1.0, rate: 1.0, desc: 'Google Cloud' },
    gc_podcast_girl:     { name: 'Podcast Girl', emoji: '🎤', category: 'voice', tier: 3, pitch: 1.0, rate: 1.0, desc: 'Google Cloud' },
    gc_wave_daddy:       { name: 'Wave Daddy', emoji: '🎵', category: 'voice', tier: 4, pitch: 1.0, rate: 1.0, desc: 'Google Cloud Wavenet' },
    gc_wave_queen:       { name: 'Wave Queen', emoji: '🎵', category: 'voice', tier: 4, pitch: 1.0, rate: 1.0, desc: 'Google Cloud Wavenet' },
    gc_wave_brit:        { name: 'Wave Brit', emoji: '🎵', category: 'voice', tier: 4, pitch: 1.0, rate: 1.0, desc: 'Google Cloud Wavenet' },
    gc_wave_aussie:      { name: 'Wave Aussie', emoji: '🎵', category: 'voice', tier: 4, pitch: 1.0, rate: 1.0, desc: 'Google Cloud Wavenet' },
    gc_neural_chad:      { name: 'Neural Chad', emoji: '🧠', category: 'voice', tier: 4, pitch: 1.0, rate: 1.0, desc: 'Google Cloud Neural2' },
    gc_neural_diva:      { name: 'Neural Diva', emoji: '🧠', category: 'voice', tier: 4, pitch: 1.0, rate: 1.0, desc: 'Google Cloud Neural2' },
    gc_neural_brit_f:    { name: 'Neural Lady', emoji: '🧠', category: 'voice', tier: 4, pitch: 1.0, rate: 1.0, desc: 'Google Cloud Neural2' },
    gc_neural_aussie_f:  { name: 'Neural Sheila', emoji: '🧠', category: 'voice', tier: 4, pitch: 1.0, rate: 1.0, desc: 'Google Cloud Neural2' },
    gc_journey_sage:     { name: 'Journey Sage', emoji: '🗺️', category: 'voice', tier: 6, pitch: 1.0, rate: 1.0, desc: 'Google Cloud Journey' },
    gc_journey_oracle:   { name: 'Journey Oracle', emoji: '🗺️', category: 'voice', tier: 6, pitch: 1.0, rate: 1.0, desc: 'Google Cloud Journey' },
    gc_journey_whisper:  { name: 'Journey Whisper', emoji: '🗺️', category: 'voice', tier: 6, pitch: 1.0, rate: 1.0, desc: 'Google Cloud Journey' },
    pl_ivy_std:          { name: 'Polly Ivy', emoji: '🎤', category: 'voice', tier: 3, pitch: 1.0, rate: 1.0, desc: 'Amazon Polly' },
    pl_joey_std:         { name: 'Polly Joey', emoji: '🎤', category: 'voice', tier: 3, pitch: 1.0, rate: 1.0, desc: 'Amazon Polly' },
    pl_kendra_std:       { name: 'Polly Kendra', emoji: '🎤', category: 'voice', tier: 3, pitch: 1.0, rate: 1.0, desc: 'Amazon Polly' },
    pl_joanna_neural:    { name: 'Neural Joanna', emoji: '🧠', category: 'voice', tier: 4, pitch: 1.0, rate: 1.0, desc: 'Amazon Polly Neural' },
    pl_matthew_neural:   { name: 'Neural Matt', emoji: '🧠', category: 'voice', tier: 4, pitch: 1.0, rate: 1.0, desc: 'Amazon Polly Neural' },
    pl_ruth_neural:      { name: 'Neural Ruth', emoji: '🧠', category: 'voice', tier: 4, pitch: 1.0, rate: 1.0, desc: 'Amazon Polly Neural' },
    pl_stephen_neural:   { name: 'Neural Stephen', emoji: '🧠', category: 'voice', tier: 4, pitch: 1.0, rate: 1.0, desc: 'Amazon Polly Neural' },
    pl_amy_neural:       { name: 'Neural Amy', emoji: '🧠', category: 'voice', tier: 4, pitch: 1.0, rate: 1.0, desc: 'Amazon Polly Neural' },
    pl_danielle_neural:  { name: 'Neural Danielle', emoji: '🧠', category: 'voice', tier: 4, pitch: 1.0, rate: 1.0, desc: 'Amazon Polly Neural' },
    pl_kevin_neural:     { name: 'Neural Kevin', emoji: '🧠', category: 'voice', tier: 4, pitch: 1.0, rate: 1.0, desc: 'Amazon Polly Neural' },
    pl_matthew_gen:      { name: 'Gen Matt', emoji: '🌟', category: 'voice', tier: 6, pitch: 1.0, rate: 1.0, desc: 'Amazon Polly Generative' },
    pl_ruth_gen:         { name: 'Gen Ruth', emoji: '🌟', category: 'voice', tier: 6, pitch: 1.0, rate: 1.0, desc: 'Amazon Polly Generative' },
    voice_vegas:        { name: 'Vegas Announcer',   emoji: '🎙️', category: 'voice', tier: 6, pitch: 0.7, rate: 0.92, desc: 'Ladies and gentlemen…', exclusive: true },
    voice_twofat:       { name: 'Bass Boss',         emoji: '🎛️', category: 'voice', tier: 6, pitch: 0.6, rate: 1.0, desc: 'Deep enough to rattle the subwoofer', exclusive: true },
};

// Category → slot name mapping
const CATEGORY_SLOT = {
    name_effect: 'name_effect',
    particle: 'particle',
    hat: 'hat',
    voice: 'voice',
};

// ── Get all unlocked cosmetics for a user ────────────────────
async function getUnlocked(userId) {
    return await quietly(async () => {
        const subject = await inventory.subjectOf(userId);
        if (!subject) return [];
        const owned = await inventory.owned(subject);
        return [...owned].filter(([alias]) => COSMETICS[alias]).map(([alias, i]) => ({ item_id: alias, category: COSMETICS[alias].category, unlocked_at: i.acquired_at }));
    }, []);
}

// ── Get equipped cosmetics for a user ────────────────────────
async function getEquipped(userId, { strict = false } = {}) {
    try {
        const subject = await inventory.subjectOf(userId);
        return subject ? await inventory.equipped(subject) : {};
    } catch (err) {
        if (!(err instanceof inventory.InventoryUnavailable)) console.warn(`[Cosmetics] ${err.message}`);
        return strict ? null : {};
    }
}

/**
 * A renderer for an item Live's catalog does not list but Inventory defines (a one-of-a-kind set made for one person,
 * say), read from the definition's attributes and checked as strictly as Inventory's own kinds: a name effect or
 * particle class Chat and the stylesheets accept, at most 16 particle characters, a hat of at most 8 with a known
 * motion, a voice's pitch and rate in range. So a new item shows in chat as soon as Inventory has it and the
 * stylesheets draw its class, without waiting for a Live release (2fat's set waited for one, 2026-10-23).
 */
const KIND_SLOT = { 'live.name_effect': 'name_effect', 'live.particle': 'particle', 'live.hat': 'hat', 'live.voice': 'voice' };
function fromDefinition(d) {
    const a = d && d.attributes;
    if (!a || typeof a !== 'object') return null;
    const num = (v, lo, hi) => (typeof v === 'number' && v >= lo && v <= hi ? v : null);
    switch (KIND_SLOT[d.kind]) {
        case 'name_effect':
            return /^name-fx-[a-z]{2,24}$/.test(String(a.css_class || '')) ? { category: 'name_effect', cssClass: a.css_class } : null;
        case 'particle':
            return /^px-[a-z]{2,24}$/.test(String(a.css_class || '')) && typeof a.chars === 'string' && a.chars && a.chars.length <= 16
                ? { category: 'particle', cssClass: a.css_class, chars: a.chars } : null;
        case 'hat':
            return typeof a.hat_char === 'string' && a.hat_char && a.hat_char.length <= 8 && (a.animated == null || ['float', 'pulse', 'warp'].includes(a.animated))
                ? { category: 'hat', hatChar: a.hat_char, animated: a.animated || null } : null;
        case 'voice': {
            const pitch = num(a.pitch, 0, 2);
            const rate = num(a.rate, 0.1, 3);
            return pitch != null && rate != null ? { category: 'voice', pitch, rate } : null;
        }
        default: return null;
    }
}

/**
 * What a chat line carries for one { slot → item id } set: { nameFX, particleFX, hatFX, badgeFX, voiceFX } (each
 * optional). `defs` (Inventory's definitions by alias) renders an item Live's catalog does not list (fromDefinition).
 */
function profileOf(equipped, defs = null) {
    const item = (slot) => {
        const alias = equipped[slot];
        if (!alias) return null;
        if (COSMETICS[alias]) return COSMETICS[alias];
        const c = fromDefinition(defs && defs.get(alias));
        return c && c.category === slot ? c : null;
    };
    const result = {};
    const fx = item('name_effect');
    if (fx) result.nameFX = { itemId: equipped.name_effect, cssClass: fx.cssClass };
    const px = item('particle');
    if (px) result.particleFX = { itemId: equipped.particle, cssClass: px.cssClass, chars: px.chars };
    const hat = item('hat');
    if (hat) {
        const hatDef = defs && defs.get(equipped.hat);
        const hatArt = hatDef && /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(hatDef.art?.media_id || '')) ? hatDef.art.media_id : null;
        result.hatFX = { itemId: equipped.hat, hatChar: hat.hatChar, cssClass: hat.hatChar, animated: hat.animated, ...(hatArt ? { mediaId: hatArt } : {}) };
    }
    // A community badge from the Workshop (network.badge): its reviewed image on OpenVibe.Media, before the name.
    if (/^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(equipped._badge || ''))) result.badgeFX = { mediaId: equipped._badge };
    const voice = item('voice');
    if (voice) result.voiceFX = { itemId: equipped.voice, pitch: voice.pitch, rate: voice.rate };
    return result;
}

/** Inventory's definitions by alias (cached by the client), or null when Inventory cannot be read. */
const definitions = async () => await quietly(async () => (await inventory.catalog()).byAlias, null);

// ── Get full cosmetic profile (for chat messages) ────────────
// strict: null when Inventory could not be read (an outage is not a verified empty profile), for announcements.
async function getCosmeticProfile(userId, { strict = false } = {}) {
    const equipped = await getEquipped(userId, { strict });
    if (equipped == null) return null;
    if (!strict) return profileOf(equipped, await definitions());
    try {
        const defs = (await inventory.catalog()).byAlias;
        return profileOf(equipped, defs);
    } catch (err) {
        if (!(err instanceof inventory.InventoryUnavailable)) console.warn(`[Cosmetics] ${err.message}`);
        return null;
    }
}

/**
 * Many people's chat profiles at once (OpenVibe.Chat's decor lookups, up to 500 ids): { userId → profile }. One
 * Inventory read per 100 people instead of one per person, so a full chat history stays inside Live's read budget.
 * `subjects` (Map of user id → subject, identity.subjectsOf) is the caller's one read of them; without it each id is
 * looked up here.
 */
async function getCosmeticProfiles(userIds, { subjects: known = null } = {}) {
    const out = {};
    for (const id of userIds) out[id] = {};
    await quietly(async () => {
        const subjects = new Map();
        if (known) { for (const id of userIds) { const s = known.get(Number(id)); if (SUBJECT_RE.test(String(s || ''))) subjects.set(id, s); } }
        else for (const id of userIds) { const s = await inventory.subjectOf(id); if (s) subjects.set(id, s); }
        const sets = await inventory.equippedMany([...new Set(subjects.values())]);
        const defs = await definitions();
        for (const [id, s] of subjects) out[id] = profileOf(sets.get(s) || {}, defs);
    }, null);
    return out;
}

/**
 * Where each item can be earned: { itemId → 'quest' } for the items Live lets OpenVibe.Quest give as quest rewards
 * (Inventory's definition grantors, ADR-054 §3). Inventory down: {} (the shop just says nothing about earning).
 */
async function earnable() {
    return await quietly(async () => {
        const { byAlias } = await inventory.catalog();
        const out = {};
        for (const [alias, d] of byAlias) if (COSMETICS[alias] && (d.grantors || []).includes('service:quest')) out[alias] = 'quest';
        return out;
    }, {});
}

// ── Check if user owns a cosmetic ────────────────────────────
async function ownsCosmetic(userId, itemId) {
    return (await getUnlocked(userId)).some((u) => u.item_id === itemId);
}

// ── Unlock a cosmetic (add to collection) ────────────────────
async function unlockCosmetic(userId, itemId) {
    const cosmetic = COSMETICS[itemId];
    if (!cosmetic) return { error: 'Unknown cosmetic' };
    if (await ownsCosmetic(userId, itemId)) return { error: 'Already unlocked' };
    try {
        const subject = await inventory.subjectOf(userId);
        if (!subject) return { error: 'This account has no OpenVibe subject yet; sign in again' };
        await inventory.grant(subject, itemId, `live:${userId}:${itemId}`);
        return { success: true, item: cosmetic };
    } catch (err) { return writeError(err); }
}

// ── Remove a cosmetic from collection ────────────────────────
async function revokeCosmetic(userId, itemId) {
    try {
        const subject = await inventory.subjectOf(userId);
        const held = subject ? (await inventory.owned(subject)).get(itemId) : null;
        if (held) await inventory.revoke(held.instance_id, 'revoked on OpenVibe.Live');
        if (subject) inventory.forget(subject);
        return { success: true };
    } catch (err) { return writeError(err); }
}

// ── Equip a cosmetic ─────────────────────────────────────────
const NOT_OWNED = 'You don\'t own this cosmetic';
async function equipCosmetic(userId, itemId, { isAdmin = false } = {}) {
    const cosmetic = COSMETICS[itemId];
    if (!cosmetic) return { error: 'Unknown cosmetic' };
    if (!await ownsCosmetic(userId, itemId)) {
        const member = isAdmin ? null : await membershipOf(userId);
        if (isAdmin) {
            // Admin bypass: auto-unlock the cosmetic, then equip
            await unlockCosmetic(userId, itemId);
        } else if (includes(member, cosmetic)) {
            // Included with the membership: a lease to the end of the paid period (renewing extends it).
            try {
                const subject = await inventory.subjectOf(userId);
                if (!subject) return { error: 'This account has no OpenVibe subject yet; sign in again' };
                await inventory.grant(subject, itemId, `live:member:${userId}:${itemId}:${member.expiresAt}`, { expiresAt: member.expiresAt, reason: `included with ${member.plan === 'pro' ? 'Pro' : 'Plus'} on OpenVibe.Live` });
                inventory.forget(subject);
            } catch (err) { return writeError(err); }
        } else {
            return { error: NOT_OWNED };
        }
    }
    const slot = CATEGORY_SLOT[cosmetic.category];
    try {
        const subject = await inventory.subjectOf(userId);
        const held = subject ? (await inventory.owned(subject)).get(itemId) : null;
        if (!held) return { error: NOT_OWNED };
        await inventory.equip(subject, KIND[cosmetic.category], slot, held.instance_id);
        return { success: true, slot, item: cosmetic };
    } catch (err) { return writeError(err); }
}

// ── Unequip a slot ───────────────────────────────────────────
async function unequipSlot(userId, slot) {
    if (!['name_effect', 'particle', 'hat', 'voice'].includes(slot)) return { error: 'Invalid slot' };
    try {
        const subject = await inventory.subjectOf(userId);
        if (subject) await inventory.equip(subject, KIND[slot], slot, null);
        return { success: true, slot };
    } catch (err) { return writeError(err); }
}

/**
 * The chat settings' "Your voice" (one thin route, PUT /api/cosmetics/voice: the browser cannot reach Inventory, Live's
 * connect-src does not name it). null: a voice picked for the person's name (the slot cleared). A voice they own is
 * worn by its instance; any other goes by alias, so Inventory can give a free one. { notReady } when Inventory cannot
 * take an alias yet: the page links to the inventory instead.
 */
async function chooseVoice(userId, alias) {
    if (alias == null) return unequipSlot(userId, 'voice');
    try {
        const known = COSMETICS[alias] ? COSMETICS[alias].category === 'voice' : (await inventory.catalog()).byAlias.get(alias)?.kind === KIND.voice;
        if (!known) return { error: 'Unknown voice' };
        // One they own, or one their membership includes (a lease): the shop's own equip.
        if (COSMETICS[alias]) {
            const r = await equipCosmetic(userId, alias);
            if (r.success) return { success: true, slot: 'voice', voice: alias };
            if (r.error !== NOT_OWNED) return r;
        }
        const subject = await inventory.subjectOf(userId);
        if (!subject) return { error: 'This account has no OpenVibe subject yet; sign in again' };
        const held = COSMETICS[alias] ? null : (await inventory.owned(subject)).get(alias);
        if (held) await inventory.equip(subject, KIND.voice, 'voice', held.instance_id);
        else {
            try { await inventory.equipAlias(subject, KIND.voice, 'voice', alias); } catch (err) {
                if (err.status === 404 || err.status === 400 || (err.status === 409 && err.code === 'inventory.not_owned')) return { notReady: true };
                throw err;
            }
        }
        return { success: true, slot: 'voice', voice: alias };
    } catch (err) { return writeError(err); }
}

// ── Get full inventory + equipped for UI ─────────────────────
async function getFullInventory(userId) {
    const unlocked = await getUnlocked(userId);
    const equipped = await getEquipped(userId);

    // Build categorized list
    const categories = { name_effect: [], particle: [], hat: [], voice: [] };
    for (const u of unlocked) {
        const c = COSMETICS[u.item_id];
        if (!c) continue;
        categories[c.category]?.push({
            ...c,
            itemId: u.item_id,
            equipped: equipped[CATEGORY_SLOT[c.category]] === u.item_id,
        });
    }
    // A member also sees every look their plan includes, ready to wear (wearing one grants it as a lease).
    const member = await membershipOf(userId);
    if (member) {
        const have = new Set(unlocked.map((u) => u.item_id));
        for (const [itemId, c] of Object.entries(COSMETICS)) {
            if (have.has(itemId) || !includes(member, c) || !categories[c.category]) continue;
            categories[c.category].push({ ...c, itemId, equipped: false, included: member.plan });
        }
    }
    // Sort each by tier
    for (const cat of Object.values(categories)) cat.sort((a, b) => a.tier - b.tier);
    return { categories, equipped, ...(member ? { membership: member.plan } : {}) };
}

module.exports = {
    COSMETICS,
    profileOf,
    getUnlocked,
    getEquipped,
    getCosmeticProfile,
    getCosmeticProfiles,
    ownsCosmetic,
    unlockCosmetic,
    revokeCosmetic,
    equipCosmetic,
    unequipSlot,
    chooseVoice,
    getFullInventory,
    earnable,
};
