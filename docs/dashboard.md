# Streamer Dashboard

The dashboard is your control center for managing your channel. Access it by logging in and clicking your username.

## When somebody in the chat may need help

When a line in your chat reads like its writer is not safe, OpenVibe.Chat tells you, and a calm notice sits at the very top of the dashboard while it is open: who wrote it, the whole line, the two lines before it, the time and help numbers to pass on (with Copy). **Answer in chat** opens your channel, **Open the line** opens it in the Moderation tab, scrolled to and marked, and **Done** closes it for you and the room's moderators, who see "Done by NAME" for a moment (with a Chat that cannot do that yet, or when the call fails, Done puts it away on this device until the same person writes more). A line from Twitch, Kick or YouTube says so ("NightOwl on Twitch may need help"), and since Live only reads those chats, the notice says an answer in your chat does not reach them. Your moderators see your room's notices on their own dashboard, marked with whose chat it is; a moderator you remove sees none from then on. A new notice comes in without a reload, and one sent while the dashboard's connection was down shows once it is back. It makes no sound, and it shows only on your own dashboard, never on a page your viewers see or in an overlay. The Moderation tab has the switch: "Tell me and my moderators here when somebody in the chat may need help." A notice somebody else marked Done, or that Chat closed, goes from the dashboard too. Switched off, the notices go from the dashboard at once; signed out or signed in as somebody else, in this tab or another, they go too, and they show again only for the person whose dashboard it is. Until Chat offers it, nothing shows. Live from a phone, the browser studio shows the same card at the top of its chat, for your own room, from the studio's own chat connection; while you share a screen or a tab it waits, so viewers never see it.

## Where from: who came from where

Turn on **Who came from where** for a slot in Go live (its own fold, off to begin with). Then, once a minute while that
slot is live, Live keeps how many watch on each place: people on OpenVibe (never AI viewers) and each platform you
restream to, as that platform counts them (Twitch, Kick and YouTube through OpenRestream). The dashboard's **Where from**
tab (`/dashboard/wherefrom`, `GET /api/analytics/where-from`) shows one sentence on top ("Kick brought the most people:
16 at a time on average, 20 at most."), viewers on each place minute by minute with the stream's title and category
changes under them, each place's average and peak, and the last 30 days side by side by title, category and hour (your
own clock). While you are live it reads again every minute. A place that gives no number says "no number", never 0.
Only numbers are kept, for 180 days, and only you see them: how long people stayed, who chats and who came back are not
on the page yet, since the platforms count viewers, not people.

With `LIVE_AUDIENCE_RECAP=1` and the stream sent through OpenRestream, a **Who came from where** card also shows after
the stream ends, at the top of this tab and on Go live's end screen, when more than one place was on. It comes from
OpenRestream's `openre.session.audience` event (once a session it counted has ended) and lists each place from the one
that brought the most: viewers on average and at most, minutes watched (an estimate: each counted minute's viewers
added up), and for an outside platform its chat lines, the people who wrote, how many of them wrote there in the 30 days
before and paid messages. A number a place did not give is left out and said by its name ("YouTube gave no viewer numbers."),
never guessed. A broadcast that was resumed (one session per stream part) shows one card for the whole broadcast:
chat lines and minutes watched add up, the average is weighed by the minutes each part counted, and people who wrote
are said as "at least" the most of one part, since one person can write in two parts. Live keeps only those counts
(`openre_session_audience`, 180 days, gone with the stream), and `GET /api/analytics/audience-recap?stream=` answers
only the streamer.

Under it, **The last 30 days** of the same slot, from OpenRestream too, shown here: nobody is sent to openre.stream.
Live's server asks OpenRestream's `GET /api/v1/streams/:id/audience?days=30&tz=` in your name, for your own slot only
(`server/openre/audience-days.js`, grant `openre.stream.read`, which Live already has), waits 2 s at most and keeps each
answer 60 s per slot and time zone; the browser's time zone is sent and checked. It shows one line per place with its
bar, **When people come** as a week by hour (Monday first, your clock), and **What brought most** by title and category
from 5 streams on, else how many streams are missing. Nothing counted yet, OpenRestream's switch off or no answer: the
box stays hidden. `GET /api/analytics/audience-days?stream=&tz=` answers only the streamer.

## When your stream may need the 18+ mark

When OpenVibe.Vision sees nudity in a picture of your public live stream and the stream has no 18+ mark, a card sits
at the top of the dashboard, under any help notice: "Your stream may need the 18+ mark". Only you see it, once per
stream. **Mark it 18+** marks the stream and its slot in one step; **It is fine** keeps it as it is, and staff can see
your answer. Nothing changes until you press.

## Schedule

The home tab's Schedule card lists your next streams from [OpenVibe.Today](https://openvibe.today/) and links to its
schedule form. A scheduled stream shows on your channel while you are offline ("Next stream", with Remind me), in your
followers' bells (at most three new schedules a day) and in calendars that subscribe to `openvibe.today/ics/@you.ics`;
going live marks it live. Live keeps no copy: `GET /api/today/channel/:username` reads Today's public API and keeps the
answer a minute.

## Stream Key

Your RTMP stream key is shown (hidden by default) for use with OBS, Streamlabs, or other RTMP software. You can regenerate it at any time — this invalidates the old key.

## API Tokens

Create long-lived API tokens for bots and integrations. Tokens authenticate via the `Authorization: Bearer hbt_...` header for REST API and chat WebSocket connections.

Available scopes: `chat`, `read`, `stream`. (A vibe coding feed has its own key on openvibe.chat/feeds since 2026-10-24.)

See [API Tokens](api-tokens.md) for full details.

## Overlays: chat, viewer count, alerts and screens

The dashboard's **Overlays** tab (`/dashboard/overlays`) holds everything you add to your streaming app as a browser
source. Its guide shows the steps for **OBS Studio**, **Streamlabs**, **IRL Pro** and other apps. Each overlay has a live
preview with sample content; pick the look on the card, and the look is in the link, so copy it again after a change.

- **Chat on your stream** (`/overlay/chat/<you>`): your chat from OpenVibe and every platform you restream to.
  Messages fade after 15, 30 or 60 seconds (or never), how many stay on screen, the text size, a dark band for busy
  video, and a text outline. Size the source
  800 × 600. One stream slot only? Each slot has its own link under its Settings on Go live.
- **Viewer count** (`/obs/viewers/<you>`): how many people watch, on OpenVibe and every platform you restream to,
  updated every 10 seconds and hidden while you are offline. **Total** shows one number with the OpenVibe mark;
  **Each platform** shows OpenVibe, Twitch, Kick and YouTube with their logos, and the total under them.
  Size it 420 × 120 for the total or 420 × 340 for each platform. Link options: `show=platforms`, `logos=0`, `bg=1`,
  `font=display|mono`, `size=<px>` (36 by default), `label=0`, `shadow=0`, `align=center|right`, `offline=show`;
  add `/<slot>` after your name for one stream slot.
- **Alerts** (`/obs/alerts/<you>`): a pop-up for follows, tips, subs, raids and goals, in any theme, at the top or
  bottom. Size it 1920 × 1080. The card's test buttons send yourself a sample (only you see it, nothing is charged).
- **Starting, break and ending screens** (`/obs/scene/<starting|brb|ending>/<you>`): full-screen pages for when
  you're off camera, with a countdown on Starting soon. Size them 1920 × 1080.
- **Your stream as a source** (`/@<you>/popout`, or `/@<you>/<slot>/popout` for one slot): just your picture and
  sound, filling the source, for a scene that shows your stream over other things. Its card's switches,
  **Clean overlay** and **Hide the volume control** (both off), build the link to copy. Link options:
  - `overlay=1`: a clean overlay. Only the picture shows, on a clear ground: no black frame, no loading card, no
    "Tap for sound" note and no "offline" line. Nothing shows while you are offline.
  - `controls=0`: no volume control, even when the mouse moves (the arrow keys and M still work). Use it with or
    without `overlay=1`.
  - `fit=cover` fills the frame by cropping; `bg=transparent` clears only the bars beside the picture; `muted=1`
    starts with no sound.

  No sign-in is needed, and none of these change your stream. An 18+ stream still asks once: answer it with
  **Interact** in OBS.

**Arrange** (off until `LIVE_ARRANGE_OVERLAYS=1`): a button above the tab's cards opens OpenVibe's Arrange editor on
them. Drag a card above or below another with the mouse or a finger, or move it one place up or down with the arrow
keys: both change only the order, the same way (no card ever covers another). Hide one or set its opacity, label and
height in its sheet, and Save: it is kept in your OpenVibe.Network account for this kind of device (phone, tablet or
computer), and the tab reads and tabs in the order it shows. Reset to default brings every card back. Saves and resets
reach your account in the order you press them, even across a reload (Live refuses an older one that arrives late);
one the site could not confirm stays pending and is sent again. If this browser signs in to another account (in
another tab) meanwhile, Live refuses it rather than keep it in that account; it waits for you. A change you make while
a Save is on its way is still unsaved when that Save answers. Leaving the tab closes the editor (it asks first about
changes you have not saved). Arranging only moves and hides cards you already have (`server/me/arrange.js`, surface
`live.overlays`).

## Vibe on stream

The **Chat AI** tab's first card. Turn on **Listen for my call word** and say it on stream ("hey vibe" unless you set
your own: 1 to 4 words, 3 to 40 characters), and Vibe, OpenVibe's assistant, acts on what you say next:

- **"hey vibe, clip that"** (also clip it, clip this, make a clip, save that) clips the 45 seconds before you said it
  from the recording and posts the link in your chat.
- **Anything else** ("hey vibe, what was the score last night?") is answered in your chat in a sentence or three, from
  your stream's title and category and what you said in the last few minutes. Turn on **Read Vibe's answers aloud** to
  hear them through chat's text-to-speech.

Vibe hears through the stream's live captions (the live timeline), about 10 to 20 seconds behind live, so it needs
OpenVibe's live captions on (`ai_timeline_enabled`) and a recording for clips. It wakes at most once every 8 seconds
of stream time, never describes anyone's looks, and its lines are AI lines in your chat. Settings: `GET/PUT
/api/vibe/settings` `{ enabled, call_word, speak }` (`server/ai/vibe-voice.js`, table `channel_vibe_settings`).

## AI chat viewers: what they think with

The **Chat AI** tab's **AI Chat Viewers** card, under **Key & Budget**, **AI source**:

- **OpenVibe.Live shared AI.** It has a daily budget you set; when today's spend reaches it, the viewers go quiet until
  tomorrow.
- **My own API key.** OpenAI, Anthropic, or any OpenAI-compatible endpoint (OpenRouter, Groq), with no cap from us.
  The key is kept encrypted in OpenVibe.AI, never in Live, and **Test connection** tries it.
- **A model on my own computer (free).** Ollama, LM Studio or llama.cpp's server on your own PC, through the OpenVibe
  Node, with no port opened.
  - **Set it up.** Install it with `--ai` from [openvibe.link/machines](https://openvibe.link/machines), then turn on
    "Let my AI use this computer's models" for that computer there.
  - **Fill in the card.** Name the computer (its `dev_` id from that page) or tick **Any of my computers that is on**
    (the fastest first, the next when one is busy), name the model as your model server does, save, then
    **Test my computer**.
  - **What it does.** Your computer writes the chat lines. Frames from the stream are described by the site's shared
    vision when it is on.
  - **Only yours.** It is never used for anyone else's channel. When your computer is off, the viewers wait: nothing
    else answers in its place.

## Chat Logs

View and manage chat messages from your streams:
- **Search** by message content or username
- **Filter** by date range
- **Purge** messages in a time range (soft-delete — excluded from future replay)

Purged messages are broadcast to live chat clients and excluded from VOD chat replay automatically.

## Emotes

Upload custom channel emotes (PNG, GIF, WebP, AVIF, up to 256KB). Toggle emote sources:
- Custom (your uploads)
- Defaults (built-in)
- FFZ, BTTV, 7TV (third-party)

## VODs & Clips

- **My Videos** — All your recorded streams. Toggle public/private, bulk delete by age.
- **My Clips** — Clips you've taken from other streams. Only clips a person made: the AI's clips of your stream are never listed as yours.
- **Clips of My Stream** — Clips people have taken from your streams. Publish or delete.
- **AI Moments** — Clips OpenVibe's AI cut from your streams when chat reacted, with a count on the tab. They are labelled "AI clip · from your stream" everywhere, credited to no one, and kept out of search. Publish, unlist or delete them here.

## AI Moments from my streams

On the **Home** tab, *Let OpenVibe's AI make Moments from my streams* (on by default) is the channel's switch for everything the AI derives from your streams and publishes: auto-clips, the frames it posts as AI notes (from VODs and "caught live") and the AI-written after-show report. Turned off, none of those jobs touch your channel and your after-show report is the stats-only one. Moments already made stay until you delete them.

**Remove what's already there**, under the switch, takes away the AI clips already cut from your own streams. It says how many first and asks once; clips people made stay. It runs on the server (`POST /api/clips/my-stream/ai-removal`; `GET` shows the run and, with `?count=1`, how many pressing would remove now), so you can reload or leave and come back to its count. Each clip goes the way a normal delete goes, through OpenVibe.Media: its files, its page and card, its search entry and its place in feeds. Every clip is checked again just before its delete, a second press while it runs gets the same run, and a clip that could not go (Media away for a moment, or a delete whose answer was lost) is counted, and pressing again tries it first. Only a channel's owner can use it, and only for their own channel. The same run takes the AI's write-up out of your after-show reports: each report stays, with its stats write-up, and leaves AI Moments; one not yet told in chat is told with the stats write-up. The AI's posted frames (notes on OpenVibe.Community) are not removed by it yet. The stream's AI overview, captions and the AI chat bot are separate settings. A category the AI inferred for your stream is shown as "Gaming · inferred" on your channel and on VOD and clip pages.

## Currency System

- **Vibes** — Tips from viewers, in credit (1.00 Vibes is $1.00 of credit; viewers spend their Vibes balance on OpenVibe's goods and services). The tips you receive can be cashed out when you're ready.
- **Channel points** — Free points viewers earn in your channel by watching and chatting (once called Nickels). They are your channel's own, spent on your rewards.
- **OpenCoins** — Free loyalty points across the whole network, kept in the Wallet. No cash value.
- **Channel rewards** — Create custom rewards viewers redeem with your channel points (TTS, sound effects, chat highlights, etc.)
- **Redemption Queue** — Fulfill or reject viewer reward redemptions.

## Your robot

On the **Robot & API** tab, put the id of a robot you paired on [OpenVibe.Bot](https://openvibe.bot/robots/new) (a Raspberry Pi car, a Cozmo, a phone or an ONVIF pan-tilt camera). Its live panel shows under your stream, and chat drives it with `!forward`, `!backward`, `!left`, `!right`, `!headup`, `!liftup` and `!say`, each passed to Bot as the viewer who typed it; who may drive is the robot's own setting on Bot.

## Donation Goals

Create funding goals visible to viewers during your stream.
