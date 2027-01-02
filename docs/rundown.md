# The Rundown (2026-11-06)

**The Rundown** (`/rundown`) is what streamers talked about, written up: the topics, each streamer's take in their own words with a link to the moment, and every stream as an episode with a recap and chapters. It replaced the Arena (the competitive drama desk: viewer-crash stories, the Lolcow Index, Clout Rankings, mic ratings and beefs). In the owner's words: "gathers topics and stuff the streamers talk about and is less about competing with eachother and more about talking shit and fleshing out stories and creating content for people to look through".

- [The desk](#the-desk)
- [What is kept, and what never is](#what-is-kept-and-what-never-is)
- [Who sees it](#who-sees-it)
- [The recording decides first](#the-recording-decides-first)
- [Deleting](#deleting)
- [Pages](#pages)
- [API](#api)
- [Data](#data)
- [Chat](#chat)
- [Settings and limits](#settings-and-limits)

## The desk

`server/rundown/desk.js` runs every 5 minutes. It reads streams' speech-to-text (`stream_timeline_events`, kind `speech`, from Parakeet; whisper for other languages) a stretch at a time:

1. **A stretch.** The unread speech of one stream, game announcer lines left out, at most ~2,400 words (about 15 minutes of talk). A live stream is read once the stretch holds 700 words or spans 10 minutes with 150 words; an ended stream is read to the end.
2. **Segments.** OpenVibe.AI's `live.rundown.segment` gets the stretch with the stream's title and category, the 50 most recent topic names (so the same subject keeps one topic) and what the stream covered so far. It returns up to 4 segments, each with:
   - a **topic**, concrete ("Supermarket fridges hacked in France", never "news"), and its kind (news, games, tech, life, music, sports, money, internet, chat, other);
   - a **headline**, **what** they talked about and **their take**;
   - the desk's **quip**, a dry late-night-host line about the take or the situation;
   - a 1–5 **score** for a reader who missed the stream (a 1 or 2 is filler and isn't kept; in-game reactions are a 2 at most). Play-by-play (kills, deaths, teammates, rounds as they happen) is not a segment: a game segment needs an opinion, a story, a plan, a bit or an argument, and the episode recap covers the rest;
   - up to two **quotes**, copied word for word, with an English translation when they spoke another language.
3. **Topics.** A segment joins the topic with the same slug, else a recent topic whose key words mostly match, else a new topic. A topic names a subject ("League autofill", "Boxing fight night"): a kind, a word for streaming or a name made only of words for a mood or the play ("Frustration and chaos in the match", "Talking with chat and teammates") is no topic (`filters.vagueTopic`), and those names are never offered back to the AI. A stream keeps its best 2 takes on one topic, and 2 with no topic: a better one replaces the weakest, the rest go. One night of League once filled a single mood topic with 106 takes of play-by-play. A topic with new takes (2 or more in all) gets its page rewritten by `live.rundown.topic`: a headline, plus a summary of who said what and where they agree or clash.
4. **Episodes.** When an ended stream is read to the end, `live.rundown.episode` writes it up from its segments: title, logline, a recap in 2–3 short paragraphs and chapters (VOD timestamps). A stream with no segments gets no episode.
5. **Crossovers.** A segment records the streamers it named. Only a whole username or display name said as it is spelled counts (`server/arena/names.js`, `wholeOnly`), never a sound-alike or a nickname. Naming someone is talking, not a fight: there are no beefs, scores or winners.

The first deploy reads back the last 7 days, newest streams first. At most 4 AI calls a tick and 40 an hour, only while AI is on and within budget. All calls go to the `live.creative` route.

**Topic pages in the batch class** (`RUNDOWN_TOPIC_BATCH=on`; off by default). A topic page can wait, so its rewrite is
queued in OpenVibe.AI's batch class (`options.latency: 'batch'`, a 3 hour deadline): the provider's own batch API at its
batch price, when AI has one. `rundown_ai_jobs` keeps the pending run id, the exact input and the takes it covers, so a
restart loses nothing; each tick collects the answers first and applies each once, metered at the cost the run reports.
A batch that ends without an answer, or is still unanswered 30 minutes past its deadline, falls back once to the
ordinary call (its own idempotency key: a restart during it replays that run, never a second, and it is metered once,
after the desk claims it); a run AI answers it no longer knows (`run.not_found`) falls back at once; a batch AI refuses
at the door is the ordinary call at once. A batch ask whose answer is lost (no answer, a timeout, a 5xx) may have been
queued anyway, so no second run starts: the next tick asks again under the same key and AI hands back the run it made;
only the third such ask in a row falls back to the ordinary call. A topic with an open batch is not due again. Deleted is deleted: deleting a
take, an episode, all of a streamer's Rundown or a VOD cancels the kept work of the topics it touched (its input blanked
at once); the next tick asks AI to cancel the run (a run not yet handed to a provider is never charged), meters it only
if it was charged anyway, and never applies it or sends it again. An answer written from a take that is gone since (by
any path), that staff hid, whose streamer keeps themself out, or whose episode or recording is no longer Everyone, is
dropped and never sent again as a fallback; every run POST (the batch ask, the ordinary call after a refused batch, the
fallback) and its one 401 retry asks first, so a take withdrawn while a POST was out is not sent by the next one. The
page is written again from what is left. Hiding a take or keeping yourself out also cancels the topic's kept work and
clears its page, as a delete does; the topic is then due again from the takes left. A page is shown only while every
take it was written from is still Everyone, so an episode or recording made non-public after its page was written takes
the page down at once (the topic and its public takes stay). A streamer who keeps themself out while the desk writes
their stream keeps nothing: no take, no episode, no announcement (asked again right before the title goes to global
chat). Only an episode everyone may read is announced: its own setting (the streamer's default audience until its share
is registered, so a fresh "Only me" episode never is) and its recording's, asked of Media itself, fresh, right before
every announcement, since a recording made private a moment ago may have its event still on the way (private, unknown or
Media unreachable: not announced). A page's text and its record of the takes it was written from change together, in one transaction; a rewrite
that brings no page only marks its takes handled, so a page with no record stays shown only while every take on its
topic is public. Records saved before 12-23 (when a failed rewrite could leave the old page under the record of the takes
it had just sent) are all marked handled and unknown by migration 0077, so those pages follow the same rule until the
desk writes them again. A search matches a topic against its page's words only while that page is shown, and against
its name alone otherwise: the text is chosen before the match, so a negated word ("-word") cannot leave a topic out by
words nobody may read either. A hide, an opt-out, a
delete, an episode or recording made non-public (the Share sheet, "Apply to all my existing episodes", Media's event,
Live's own VOD pages, a recording Media's ready event seeds private) and a deleted VOD each drop the Rundown pages
rendered for anons, and once more when the change commits if it was made inside a transaction, so none keeps
the words in its description; a page read while one of those landed is read again, and never
kept. No shared cache may keep a Rundown page or its Markdown twin (Cache-Control `private, max-age=0, must-revalidate`; the first page no-store),
since only Live can drop its copy at once. A finished row keeps no input, and goes with its topic.

**Episodes in the batch class** (`RUNDOWN_EPISODE_BATCH=on`; off by default). An episode write-up waits the same way
(a row of kind `episode`, keyed by the stream), with the same deadline, collection, one fallback and metering. While it
waits the stream is not read again, and nothing shows: the episode, its picture and its chat announcement all come from
the answer, so they appear when it lands, together. The announcement keeps its rule (once, within 6 hours of the
stream's end); the 3 hour deadline and its 30 minute grace fit inside that. Deleting the episode, all of a streamer's
Rundown or its VOD cancels it for good; deleting one take cancels it and the desk asks again from the takes that are
left. Each run is attributed to the streamer, as the ordinary call is. An answer written from a take gone or taken
down since (the fallback does not send it either; the desk asks again from what is shown), for a streamer who opted out since, or for a write-up deleted since is
dropped, even when the delete lands while the answer is being written. One still waiting when staff hide one of its
takes or its episode, when its streamer opts out, or when its stream is erased is cancelled like a deleted one: its
words are blanked at once, never sent again, and AI is asked to cancel the run; after a hide the desk asks again from
the takes still shown. As for a topic page, the takes are asked about again right before each run is POSTed (and before
its one retry), so a take hidden or an opt-out while a batch ask awaited its refusal is not sent by the ordinary call.
An episode is its streamer's own page, shown with its own audience, so it is written from takes whose episode or
recording is not Everyone too (only an Everyone episode is announced). An opt-out while AI writes the episode keeps
nothing, and the desk is done with that stream. An unlisted stream gets no AI and is announced to nobody (migration
`0078`). So when a stream's slot goes unlisted while its write-up waits, the write-up is cancelled the same way: the
words are blanked, nothing is sent, written or announced, and AI is asked to cancel the run. That holds even when the
slot goes unlisted while the answer is being written. The stream is not finished, so if it is listed again the desk
writes it up anew. Turn it on only once a rollback past the release that added it is ruled out: the release before reads every
open row as a topic.

**Before claiming a batch saving** (plan 237), read `GET /api/admin/ai/batch-savings?days=30` (admin;
`server/ai/batch-savings.js`). Every metered run keeps the tier OpenVibe.AI says it really ran on
(`ai_usage.service_tier`, migration `0091`): `batch` only for an answer from a provider's own batch API. A run that
was asked for batch but re-routed, or the one fallback after an expired batch, ran ordinary and counts as `standard`.
Rows that name no tier (from before this release, or an AI that did not say) show as `not reported` and count as
neither, as does a paid failure; a streamer's own key and a run's ceiling still held (migration `0086`) are left out. For each workflow kind that has a batch run (`rundown_topic`, and
`rundown_episode` with `RUNDOWN_EPISODE_BATCH`), each model shows its completed runs, their cost, cost per run and cost per
million tokens by tier. `batch_vs_standard.saving_share` is the least saving of the batch runs against the ordinary
runs of the same model, whatever that model's input and output prices (a batch run that only read a longer input is
no saving, though it costs less per token), and stays `null` (with `why`) until each side has 5 completed runs that carry tokens (`token_runs`; a completed row with no tokens shows in `runs` but is no sample, and its cost sets no ordinary price). Turning a batch switch on in production
is the desktop's call; this read only reports.

## What is kept, and what never is

Speech-to-text hears a stream's whole audio track. On 2026-10-18 the Arena's "quote of the day" was League of Legends' announcer ("You have slain an enemy"), credited to a streamer. The desk's rules (`server/rundown/filters.js` and the prompts in OpenVibe.AI):

- **Game lines** (League, Counter-Strike and Valorant announcer and system lines) never reach the AI and are never a quote. Neither does a line heard word for word on 3 or more different streams in 30 days: a game's voice lines ("Wanna see a trick?"), speech-to-text's hallucinations on silence ("Thanks for watching, and I'll see you in the next video.") and stock filler. The prompt tells the AI that announcers, characters, lyrics, ads, video narration and articles read aloud are never the streamer; a reaction to them is the take.
- **Other languages.** A line in a language the streamer doesn't speak never reaches the AI. Their languages are those in 10% or more of their lines over 30 days, the top one always: iZoR_One speaks Greek and English, so a Portuguese clip playing in the background isn't theirs.
- **Who speaks each line.** The AI first returns `others`, the times of the lines that aren't the streamer (game characters, videos, songs, other people). A quote from one of those lines is dropped, and so is a segment whose lines are mostly theirs. A game character's boasts ("Kneel before me or bleed out.") are the game even in English.
- **A quote** is kept only when it is in the streamer's own lines the AI read, word for word.
- **No invented accusations.** A headline, account or take that uses an accusing word (threat, attack, scam, hacked…) the transcript never used drops the whole segment; in a quip, only the quip goes. Episodes and topic pages follow the same rule.
- **Nothing that places a person.** The prompts forbid writing or quoting where anyone is, lives or will be (named places, events, schools, towns, time zones), their school, workplace or family. After the AI, `filters.privateDetail` drops any segment, quote, quip, episode text or topic page that names a time zone, a school, a street address, a phone number or an email address. When someone seems to be under 18, the desk is kind: no roasting and nothing about school.
- **Kind, not cruel.** The prompts forbid mocking anyone's race, religion, sexuality, gender or disability, sexual content about anyone, threats and self-harm jokes. Describing people is fine (2026-10-31). Swearing is fine.
- **Names and pronouns.** Names are written exactly as given, and people are called by their name or "they".
- **Opting out.** A streamer can keep themselves out ("Keep me out of The Rundown" on their page, `PUT /api/rundown/opt-out`; the Arena's opt-outs carry over). The desk stops reading their streams, and what was written about them is set aside (status `out`); an answer the AI was still writing when they opted out is dropped, and a take stored after the opt-out is stored `out`. Coming back restores it, never anything staff took down.
- **Staff** take an item down with `POST /api/rundown/hide {type, id}` (segment, episode or topic). Hiding an episode hides its takes too (a topic page written from one is cleared, and a take the desk stores later for that stream is stored hidden). No page, list or topic page shows an item whose streamer keeps themself out or whose episode staff hid, whatever the item's own status: that covers a take stored `live` while the opt-out or the hide landed, and takes of episodes hidden before this rule. A hidden episode's takes leave the day page and its summaries with it, for everyone.

## Pictures

Every episode gets one picture of its own, stored in OpenVibe.Media at 1200×630: the stream's own most interesting
moments laid as prints over a funny editorial illustration of what was talked about (the owner, 12-12: "a variety of
frames that it deems interesting combined together with the ai image generation tools"). It is the Rundown's card in
the feed; until it exists (or when it is refused) the card has no picture rather than another one standing in.

- **The moments.** `server/rundown/art.js` takes up to eight seconds worth a look: the episode's best takes by score
  (a little way into each), the AI's moments (`ai_moments`), then where people clipped, two minutes apart at least; an
  even spread over the episode fills the rest. Media's `object.frames` job cuts those frames from the public recording
  (`legacy:live:vod:<vod_id>`; a private recording gives none), asked again with the same `Idempotency-Key` until it
  is done (a queued job waits five minutes, it is not an attempt). The three most interesting are kept: never black, a
  white flash or a flat card, never a near-copy of one already kept (entropy and sharpness, a difference hash).
- **The picture.** With art, the art fills the card and the frames sit on its right as tilted prints. Without art, the
  best frame blurred and dimmed is the ground under two or three prints (one frame alone fills the card). Frames alone
  make a picture at once when the art cannot be had (no image route, AI off or past its budget, the month's cap); the
  row says `art: …` and the art is asked for again after six hours, doubling, up to six times, while the frames picture
  stays shown, then replaced by frames and art together.

- **The words decide first.** The episode's text goes through `server/ai/explicit.js` before any prompt leaves Live. A
  `sex_acts` or `minor_sexual` text is **refused**: no picture at all, no prompt is sent, and the row says why. Text
  that mentions a minor (a baby's cameo, a kid on the call) gets the stream's own frames and no AI art: nothing is drawn
  of a child (12-12; it was refused outright before, and six episodes had no picture). The prompt itself also forbids a real person's likeness, text/letters/logos,
  sexual content, minors, gore, drugs and firearms; it asks for symbolic, cartoonish objects rather than faces.
  The words sent are the episode's words as they are when the job runs, never the copy queued with the row: a take or
  topic staff took down, or a streamer kept out, is not in them. They are read again right before each ask; when they
  changed meanwhile nothing is sent, and the next turn reads them again (not a try).
- **One per episode.** `rundown_pictures` (migration `0042`) has the stream id as its key. The desk queues a row when
  it writes an episode; a second write never makes a second picture, and an episode deleted with its write-up takes
  its row with it.
- **Due-based, not a loop.** `server/rundown/pictures.js` runs every minute and claims at most one due row. A network
  failure waits 15 minutes, then 30, 60, 120 and is final after four attempts. A worker that dies after claiming a row
  releases it after five minutes.
- **What a failure means** is read from its code and HTTP status first and its words last, and the row's error keeps
  both (`… [policy.floor_refused 503]`). A refusal by code (`policy.floor_refused`, OpenAI's `moderation_blocked` …) or
  a provider's safety refusal is final at once and is never asked of another route. Waits are not tries: the month's
  cap, a daily allowance (the next UTC day; AI's `image.daily_cap` too), any other spent allowance or rate limit (its
  `Retry-After`, or 15 minutes; AI's windowed `429 quota.exceeded` is one of these, not the month's cap), another
  picture's ask still open under the cap (two minutes) and work still running.
- **One key per piece of work** (migration `0083`). Each new ask gets a new `Idempotency-Key`; the row keeps it only
  while that work is not over. Work whose end is not known is in flight: a run still running after its wait, a poll
  that failed, a request that timed out or whose connection broke after it was made, a gateway's 5xx without AI's own
  code, a 2xx that cannot be read, an exception after the ask went out. Only an answer that says what happened, or a
  connection that was never made, is not. In-flight work is asked again with the same key two minutes later,
  uncounted, for up to an hour; after that each ask is a counted try, but still under the same key: one run per key,
  so asking again can only find the work, never buy a second one. A picture that was paid for but not stored is asked
  again under its key too, so it is never bought twice. A key whose work ended (refused, failed, unanswered) is never
  asked again: OpenVibe.AI keeps a run per key for good, failed ones too.
  Each claim carries a token every write checks, so a result that comes back after an owner's remake or a desk rewrite
  never lands on the newer row; a remake while work is still running answers 409 until it ends.
- **The month's cap.** Live's own ledger is the cap's only authority: OpenVibe.AI binds `max_cost_usd` only to a
  Balance hold, and a Live service run has no payer, so nothing on AI's side stops a run at what is left.
  `rundown_picture_charges` has one row per piece of work (its idempotency key, the named ask and the network route's
  together), written before the ask goes out, under one lock: `open` at what is left of the cap (its `ceiling_usd`,
  also sent as `max_cost_usd` to the chosen model and to the network route alike, and again unchanged on every replay).
  Under a cap only one ask is open at a time, so no two workers or processes spend the same remainder, and the cap can
  be passed only by the one ask that was open when it was reached. When the work ends the row becomes `measured`:
  what AI reported it cost (a picture's `cost_usd`, a run that ended without a picture but reported a cost, 0 for an
  ask AI refused or failed, whose routes charge no failed run). A picture made with no cost reported, and work given
  up on before its end was known (the row failed, remade or deleted, its art out of tries), becomes `unmeasured` and
  stays counted at its ceiling; a later reported cost replaces that once. The month counts all three, so a picture
  whose storing failed, or a row later remade or deleted, still counts, and a replay is never counted twice. A cap that
  is reached leaves the row pending (or a picture waiting for its art) until the next month without using a try; the
  row's own work in flight is still asked again, under its key and ceiling. What the previous release adds to a done
  row's cost during a deploy (it books no charge) counts too: the row's cost over its stream's measured charges.
- **Words taken back are not sent.** Right before each ask (under the ledger's lock, and again before the network
  route after a named ask failed) the job checks that the episode is still live (not deleted, taken down by staff or
  kept out by its streamer) and the row still its claim's; if not, nothing is sent and the row fails as gone (at once,
  or on its next turn).
- **AI and Media.** The image is asked for through OpenVibe.AI's Exchange-compatible `POST /v1/images/generations`
  (model, size, `Idempotency-Key`), which routes the model the owner chose. When that route is not configured on the
  network yet, the job falls back once to the ordinary `ai.image` workflow; a later `AI_IMAGE_MODEL` turns it on
  without a Live deploy. A picture that route did not make has the route's own reason as its error: a refusal is final,
  a daily allowance or cap is waited out, and an answer from the test stub or with no image is not a picture. A picture
  made after the chosen model failed records the route's model, or `auto (the network route)`, never the chosen model.
  The answer is resized and cropped to 1200×630 and uploaded through Live's Media client as the
  streamer's file. `GET /api/rundown/streams` carries the result as `episode.picture_url` (null until it exists).
- **Where it shows.** Every episode card (the front page, its episodes view, the streamer's page, "More from") and
  the top of the episode page draw `picture_url`, and only it: a stream thumbnail or the streamer's face is never
  passed off as the episode's picture, and a picture that fails to load leaves the card without one. A remake keeps
  the last finished picture shown until the new one is done; words re-judged as unpicturable show none, and an NSFW
  stream or channel shows none, as with its thumbnail.
  `test/rundown-episode-picture-chrome.test.js` checks it at 390 and 1280 px in a light and a dark theme.
- **The share image.** The picture the episode's cards show is also the `og:image` (and `twitter:image`) of its page,
  `/rundown/e/:id`, so a link posted in a chat or a feed shows the episode; a remake keeps the last picture until the
  new one is done. The Rundown's generic card stays when there is no picture, when the words were refused, when the
  stream or its channel is NSFW, or when that check fails or stalls. A kept page head asks again on every hit, and so
  does its last good copy (`LIVE_SEO_STALE`) before it is sent, so a stream marked NSFW later, a refused remake or a
  new picture changes it at once; while one such check for an episode hangs, no second one is started (no picture
  until it answers). A withdrawal that lands while that check runs wins: the kept head or copy is not sent, the page
  is read again. An episode a stranger may not open has no page head at all.

The owner's controls are in the admin panel (OpenVibe.Network `/admin#ai`, "The Rundown's episode pictures") and in
Live's API, owner-only:

| Method | Path | Notes |
|---|---|---|
| GET | `/api/admin/rundown` | `settings`, this month's `spend` (`usd`, `cap_usd`, `remaining_usd`, `pictures`, and of `usd`: `measured_usd`, `open_usd`, `unmeasured_usd`) and the recent pictures with their status, cost and error |
| PUT | `/api/admin/rundown/settings` | `{settings: {enabled, model, size, style, monthly_cap_usd}}`; validated before one configuration revision is written; an empty cap means no cap |
| POST | `/api/admin/rundown/episodes/:streamId/remake` | "Remake this episode's picture": a fresh attempt (a refusal is re-judged), started at once in the background; 409 while the picture is being made |

## Who sees it

A streamer decides who sees their Rundown with the same Share sheet the rest of the network uses: **Everyone**, **Anyone with the link**, **Specific people**, **Only me** (`server/rundown/visibility.js`, `server/rundown/sharing.js`).

- **One setting per episode, not per take.** An episode is registered in the sharing system when the desk writes it up (`kind rundown-episode`, service `live`, the stream id as its resource), and its Share sheet changes it afterwards. **A segment follows its episode:** the pages read the episode's setting, never a second one. The share row goes when the episode is deleted (see [Deleting](#deleting)).
- **The default** is in **Your Rundown**, the box at the top of the streamer's own Rundown page (`/rundown/<username>#mine`; the line under the Rundown's title links to it when signed in) (`GET|PUT /api/rundown/settings`, `server/rundown/settings.js`): Everyone until the streamer changes it. It applies to the write-ups made from then on. **Apply…** beside it (one confirmation) moves every live episode the streamer already has to the chosen audience, through the sharing system's own update; an episode that already has its own setting keeps it until they ask for that. Specific people is never applied in bulk: it needs a list per episode, and the Share sheet stays the place for it.
- **Each episode has its own Share sheet.** That is the only place its setting is changed (`/api/v1/<kind>/<id>/share`, the network's own share API, `server/rundown/sharing.js` and `shareRouterFor` in `server/index.js`); there is no second Rundown-only control (the after-show report's page offers the same sheet for the same setting). On their own episode the streamer sees **Who sees it** (and, when the recording is stricter, that the episode follows it and where to change that), **Share** and **Delete episode**; the episode and streamer reads answer `mine`, so these never wait for the page's signed-in state. An episode with no share row (written up before the sharing system, or its registration failed) has its streamer's default audience everywhere it is read, never Everyone by default, and its owner's first visit registers it with that audience, which it already had.
- **Keep me out** stays and is stronger: it means Only me for everything and no new write-ups at all while it is on. Coming back restores the write-ups, never anything staff took down.
- **The streamer sees all their own items everywhere**, each non-public one marked with a small chip ("Only me", "Link", "3 people").
- **A take that names another streamer** never reaches that streamer's page and never notifies them while it is not Everyone.

### Gathered pages show Everyone only

The pages that put many people's items together show Everyone items and nothing else:

- the front page and stream by stream, the topics index, topic pages, trending, who's been talking, the streamer list, and the "more from the streamer" on an episode page;
- the counts ("789 takes", "4 streamers") count Everyone items only;
- a session of an agent stream that is not public (or of an agent slot with no agent stream row) is not Everyone there, whatever its episode and recording say, as on its episode page (`visibility.AGENT_OPEN_SQL`; the day page and the topic pages ask it too); its streamer still sees it;
- a topic whose takes are all non-public disappears from those pages, and its page answers 404;
- a topic's page (headline and summary) is written from its Everyone takes only: a take of a non-public episode or recording, or of a streamer who keeps themself out, is never sent to AI for it (a topic with none left has no page);
- **the after-show report follows the same setting** (`/recap/:streamId`, `server/recap/routes.js`): a list of reports shows Everyone ones plus the streamer's own, and `GET /api/recap/:streamId` answers 404 to a reader the episode is not shared with.

Who may open one episode: Everyone and Anyone with the link are open to anybody; Specific people is the people on the list; Only me is the streamer.

**Views.** A take and an episode say how often they were seen, in OpenVibe.Media's one view store (openvibe-shared `ov-views.js`, 4.532.0 or later, which fills `data-ov-view-count` and sends `data-ov-view-open` by itself): a card on screen for a second counts once, the episode page counts as opened once per visit, and the eye and the number stand beside the time (a folded take's at the end of its line). Only items the read marks `counted` take part: Everyone, a recording that is not stricter, no agent stream kept to its owner, not adults-only (`countedFor` in `server/rundown/read.js`, one query, a failed one counts nothing). The episode page's own audience check has the last word on its episode and takes. A counted item comes with its ref (`view_ref`: `live:take:<key>`, `live:episode:<key>`), a random key made the first time the item is counted and kept in `rundown_view_refs` (`viewRefsFor`), never its number: Media answers a count for any ref it is asked without asking Live, so a ref must not be one a reader can make up from an id. Being kept rather than derived from a secret, an item's ref, and the total Media keeps under it, outlive any rotation of Live's secrets. An item narrowed to fewer people comes with no ref and nothing on Live counts under its old one; a failed read of the refs hands out none and counts nothing. What Media still answers for an old ref somebody kept is the number the item had while it was public (the owner's decision of 12-26). A page drawn while the item was public does not keep adding to it, because Media counts any ref it is sent: no card is drawn counting. Each carries its ref as `data-rd-view`. When it comes on screen, the page asks Live again (`POST /api/rundown/views/check`, `stillCounted`: the read's rule, now), and only a ref still counted gets the `data-ov-view` that ov-views.js counts. A card that leaves the screen, or whose tab is hidden, within its second is taken back and asked about again the next time. One whose impression was sent counts no more on that page. While anything on a page counts, and when its tab comes back, the page asks again every 20 s; what is no longer counted loses its markers at once (`_rdViewsOn` in `public/js/rundown.js`). So a folded take opened later, or a card scrolled to later, adds nothing after the change. An episode page left open after the change sends only what ov-views.js sends before the next check (20 s at most, such as its 5 s mark) and the closing event when its marker is taken off; nothing after that. A check that fails counts nothing. Leaving the Rundown for another page takes the episode page's open marker off (`stopRundownPage`, from app.js `teardownRoute`; the section is only hidden), so its clock stops at the move and coming back is one new open; an episode still loading when the reader leaves is not drawn when its answer comes, so it mounts no marker after the move. A browser that asks not to be tracked sends nothing and still sees the numbers.

## The recording decides first

An episode is the write-up of one stream, and its VOD is that same stream. They must not disagree in the direction that leaks, so **the recording decides first**.

- **The rule:** the episode's audience is the stricter of its own setting and its VOD's visibility. Order of strictness: **Only me**, then **Specific people**, then **Anyone with the link**, then **Everyone**. A segment, the whole episode and the after-show report all follow it.
- **Specific people on both sides:** the people on both lists.
- **A stricter VOD** (unlisted or private) takes the episode, its segments and its report with it at once, and the episode page says **"Following the VOD: unlisted"**.
- **A VOD that becomes public again** gives the episode back its own setting. It never becomes wider than the streamer chose for the episode.
- **Where the VOD's setting comes from** (`server/rundown/visibility.js`):
  - Live's own VOD pages apply it in the same request (`server/media-proxy/vods.js`, including bulk);
  - a change made elsewhere (MediaHub, openvibe.video) arrives as Media's `media.object.visibility_changed` event (`server/media-proxy/outcomes.js`);
  - until that event lands, the episode page re-checks through `media-client` when it is opened, cached 60 s.
- **A stream recorded in parts** has one VOD audience, the strictest of the parts its takes came from (as Media closes a recording when any part is not public). A re-check asks Media about every part; one part's change tightens it at once but never widens it alone: a widening keeps the stricter audience and asks Media about every part. A person taken off one part's list loses access at once, even when Media cannot be asked about the others; a person added waits until every part says so. When only some parts answer, their answers still tighten what is kept (a part that says Specific people is never read as Everyone) and never widen it, and the episode page claims no fresh read. A re-check that another change overtook while Media was asked only tightens too.
- **Media's words** map onto the four: `public` → Everyone, `unlisted` → Anyone with the link, `private` → Only me. Media has no Specific people, so a VOD's people list is Live's own, and the two lists are intersected.
- **Segments with no VOD** (nothing was recorded) follow the episode alone. **A deleted VOD** removes its write-ups (Live #605, unchanged).

## Deleting

The streamer can delete their own items. Each delete asks first, in the page (a sheet on the phone, a card on a wide screen), and says what goes (`POST /api/rundown/delete/*`, `server/rundown/delete.js`):

| What | From where | What goes |
|---|---|---|
| **One take** | the bin button on the take, wherever it is listed | that take |
| **One episode** | **Delete episode** on the episode page, next to Share | the episode, all its takes, its after-show report; the page then offers **Write this stream up again** (`POST /api/rundown/restore`) |
| **All my Rundown** | **Delete my Rundown** in Your Rundown | every take and episode of theirs, and the after-show reports, plus an offer to also "Keep me out" from now on (`keep_out`) |

- **Deleted is deleted.** The rows are removed, not hidden. Topics recount and a topic left with nothing is removed, its page cleared. The sharing row goes with the episode.
- **The day's summaries go too.** "Today's rundown" card and the day's cited summary are stored per day, and each
  lists every take it was written from (`take_ids`, `source_ids`). One is stored and served only while all of those
  takes are still public, so a take deleted (or made private) while the AI was writing leaves nothing behind,
  whichever finished first. A delete marks each day of its takes before the rows go and again after, then drops a summary that read a
  deleted take (or one from before summaries listed their takes); one that never read it stays, and so does a clean
  one written meanwhile. If that clean-up fails, the delete still succeeds, the summary is not served, and the day's
  mark stays until the Today job's next check (every 5 minutes) finishes it; a deleted VOD whose write-up could not be
  dropped is retried the same way. Today's card is written again at the next check from what is left; a past day keeps
  no card (`server/rundown/today.js` `markWithdrawn`, `forgetTakes`, `retryPending`).
- **No stale copies.** A delete empties the cached Rundown pages at once, and so does every other withdrawal (staff
  hiding, an opt-out, a recording made private, an episode's audience changed from My Rundown or the Share sheet). No other cache may keep a copy without
  asking again: the other Rundown pages say `Cache-Control: private, max-age=0, must-revalidate`, and `/rundown` itself and
  `GET /api/rundown/day/:date` say `no-store`.
- **The receipt:** "Deleted 1 episode and 12 takes", and "…, and cleared the summary of 1 day" when a summary went.
- **The VOD stays.** Deleting a write-up never touches the recording.
- **The desk does not write that stream up again** unless the streamer asks: `POST /api/rundown/restore` ("Write this stream up again") lets the desk read that stream once more.
- **Staff hiding** (`status 'hidden'`) stays as it is, for moderation.

## Pages

- `/rundown`, the front page:
  - the masthead (date, counts) and the "On air now" strip, showing who is live and what they are talking about (their latest take everyone may see, and its topic; nothing from an Only me episode or one staff hid);
  - **Today's rundown:** one AI-written card from today's takes: a headline, the day in a few sentences and up to three highlights, each linking to the take it came from (rewritten at most every 30 minutes while new takes arrive);
  - **Top take:** the best take of the last day (else the week), its quote set large;
  - **Stream by stream:** each stream the desk wrote about, newest first, with its episode title and logline (or, live, a Live now tag) and its 3 best takes on a timeline: the moment's timestamp (▶ to the VOD), the topic, the headline, the quote (else what they talked about), the desk's quip and reactions. "Read the episode" opens the rest. 8 streams a page (`/api/rundown/streams?before=`);
  - **Trending topics** this week (most streamers, then most takes);
  - **Who's been talking:** each streamer with their top topics, and how the desk works.
- `/rundown/topics` lists every topic, by most recent or most talked about, with a filter by kind.
- `/rundown/t/<slug>` is one topic: the desk's summary, every take (newest first), and the topics that came up in the same streams.
- `/rundown/e/<streamId>` is one episode: logline, recap, chapters, what they talked about, and more from the streamer. A live stream shows what the desk has heard so far.
- `/rundown/<username>` is a streamer's page: what they talk about (topics with counts), best lines, episodes and crossovers.
- **Everyone sees the same pages; what is on them differs.** A signed-out reader, or anybody but the streamer, gets Everyone items only (see [Who sees it](#who-sees-it)). The streamer sees their own items everywhere, each non-public one marked with its audience chip.
- **Every card:**
  - reactions (🔥 😂 💀 🧢 💯), one per reader;
  - ▶ to the moment in the VOD;
  - 🔊 to hear a quote in the streamer's chat voice (`/api/rundown/voice/<user>?t=`, server/arena/voice.js).
- **Search:** the front page and topic index are indexed. Topic, episode and streamer pages are AI-written text about real people, so they are `noindex,follow` (server/seo/pages.js).
- **Old links:** `/arena` and its pages redirect (301) to `/rundown`, and a fighter's `/arena/<username>` goes to `/rundown/<username>`.

## API

`GET /api/rundown/day/:date` (also `today`) returns an AI Today's UTC day summary and a paginated, chronological
timeline. Query `offset` (default `0`) and `limit` (default `50`, maximum `100`) to page the timeline. The response
uses the same public audience rules as the Rundown pages; signed-in readers may also see their own non-public items.

`today` is the day's card (server/rundown/today.js): a `headline`, a `summary` of two to four sentences and up to
three `highlights`, each `{ take_id, line, stream_id, username, topic, url }` where `url` is the take's anchor on its
episode page (`/rundown/e/<streamId>#rd-take-<takeId>`). The card is written by OpenVibe.AI's `live.rundown.today`
workflow from up to 30 of the day's takes (sampled across the day when there are more), and is stored per UTC day.
The job checks every 5 minutes, writes the first card once the day has a visible take, and after that rewrites
it at most every 30 minutes and only when a take newer than the stored card has arrived; it starts nothing under
`LIVE_DRILL`. The stored words go through the same public-text filter as the rest of the Rundown and a card that
fails the explicit-content check is never stored or served, nor is one whose takes are not all still public (see
Deleting). `null` means no card yet (too few takes, AI off, or the job has not run). The page's server render shows the same card (kit markup, `server/rundown/today.js:ssrHtml`).

The older `summary` (sentences with citations) is owner-switch controlled by the owner-only site setting
`ai_rundown_day_summary_enabled` (default off), is written from the day's public takes only (it is cached once for
everyone), is cached per UTC day while every take it read is still public, refreshes at most hourly while that day is
live and remains fixed after it ends. An answer with no cited sentence, or a call that failed, is stored too and
served as `summary.status: "unavailable"` for an hour, then asked again; requests at the same moment share one run.
Only the first page (`offset` 0) carries `summary`; later pages answer `summary: null`. Days with fewer than three
visible takes return `summary.status: "too_few_takes"`. Each generated sentence carries `take_ids`, each one of the (at most 30) takes the model read and `source_ids` lists; sentences without valid take citations or which fail
the existing explicit-content check are omitted; each sentence also includes `channel_ids` for channel links. When
`today` is ready the page draws that card in place of the sentences; the sentences remain as the fallback.

Example response:

```json
{
  "date": "2026-11-09",
  "summary": {"status": "ready", "generated_at": 1794272400000, "sentences": [{"text": "Ari discussed the new game update.", "take_ids": [481], "channel_ids": [12]}]},
  "timeline": {"items": [{"id": 481, "time": "2026-11-09 18:32:00", "channel": {"id": 12, "username": "ari"}, "topic": {"title": "Game update", "slug": "game-update"}, "vod": {"id": 90, "sec": 625}}], "total": 1, "offset": 0, "limit": 50, "next_offset": null}
}
```

`/api/rundown` (server/rundown/routes.js):

| Method | Path | Notes |
|---|---|---|
| GET | `/` | `on_air`, `lead`, `streams` (+ `streams_next`), `trending`, `voices`, `counts` |
| GET | `/streams?before=` | the next page of stream by stream |
| GET | `/topics?sort=recent\|most&kind=` | every topic |
| GET | `/t/:slug` | `topic`, `takes`, `related` |
| GET | `/e/:streamId` | `episode`, `stream`, `segments`, `more` |
| GET | `/s/:username` | `user`, `episodes`, `topics`, `lines`, `crossovers` (or `opted_out`) |
| POST | `/react {type, id, reaction}` | segment or episode; fire, lol, dead, cap, facts; the same again takes it back |
| POST | `/hide {type, id}` | staff |
| GET, PUT | `/opt-out {out}` | signed in: keep yourself out (or come back) |
| GET, PUT | `/settings` | signed in: "Your Rundown": the default audience for new write-ups (`apply: true` also moves the existing live episodes), and whether you keep yourself out |
| POST | `/delete/take {id}` | signed in: delete one of your takes |
| POST | `/delete/episode {stream_id}` | signed in: delete one of your episodes with its takes |
| POST | `/delete/all {keep_out}` | signed in: delete all your Rundown, optionally keeping yourself out from now on |
| POST | `/restore {stream_id}` | signed in: "Write this stream up again" |
| GET | `/voice/:user?t=` | a line in the streamer's chat voice |

A person in any answer is `{ id, username, display_name, avatar_url, profile_color }`. A stream in `on_air` or `streams` also carries `thumbnail_url`: its public VOD's thumbnail once it has ended, its live frame while it is on air, and `null` for an NSFW stream or when Media has no picture.

## Data

Migration `0010_rundown.sql`:

- `rundown_topics`: slug, title, kind, the desk's headline and summary, counts, first and last seen.
- `rundown_segments`: stream, streamer, topic, seconds, headline, what, take, quip, score, verified quotes, named streamers (`mentions`), VOD, said at.
- `rundown_episodes`: one per stream, holding the title, logline, recap, chapters, VOD and minutes.
- `rundown_progress`: how far the desk has read each stream.
- `rundown_pictures` (migration `0042`): one row per stream: `status` (`pending`, `working`, `done`, `refused`, `failed`), the source text and prompt hash, the model and size, the Media key and URL, `cost_usd`, `attempts`, the idempotency key, `next_attempt_at` and the last error. An episode's picture is its `done` row.
- `rundown_reactions`: readers' reactions.

Migration `0030_rundown_audiences.sql` (expand only, 2026-11-06) holds what the sharing system does not know:

- `rundown_visibility`: per stream, what the recording decides as the last thing Live heard about it (`vod_audience`, and `vod_members` for Specific people, which Media has no notion of). A stream with no row is Everyone.
- `rundown_prefs`: the streamer's default audience for new write-ups, and the audience of their episodes that have no share row yet. No row is Everyone.
- `rundown_deleted`: a write-up the streamer deleted; the desk never writes that stream up again on its own.

An episode's own setting is not here: it is the sharing system's share row (`kind rundown-episode`, service `live`, `resource_id` the stream id), in the SDK's `shares` and `share_members` tables (Live's migration `0027`). `scripts/rundown-vod-backfill.js` fills `rundown_visibility` from Media for every stream already written up.

The Arena's tables are no longer written. Its pages, styles and readers are gone (the recap, the home digest, the star pick and the VOD stats read The Rundown); its server code and `/api/arena` went on 2026-10-19 (Live#264), and its tables with migration `0015_drop_arena` (applied after 2026-10-23 18:34 UTC). `arena_opt_outs` stays: it is The Rundown's list of streamers who keep themselves out.

## Chat

When an episode is written within 6 hours of its stream ending, it is announced in global chat as **THE RUNDOWN**, at most 3 an hour. Chat still forwards the Arena's commands: `!arena [user]` answers with the streamer's latest episode and topics plus a link, and `!hype` and `!beef` say beefs are gone and point to The Rundown.

## Settings and limits

| Key | Default | Effect |
|---|---|---|
| `rundown_enabled` | `true` | `false` stops the desk (pages keep what was written) |
| `rundown_picture_enabled` | `true` | `false` stops new episode pictures (the thumbnail stays the fallback) |
| `rundown_picture_model` | `openai/gpt-image-1-mini` | the Exchange model id the picture is asked for |
| `rundown_picture_size` | `1536x1024` | the generation size; the stored picture is cropped to 1200×630 |
| `rundown_picture_style` | a funny, warm editorial illustration: thick ink lines, flat colour, a little surreal, magazine cover energy | the style line in the prompt |
| `rundown_picture_monthly_cap_usd` | `5` | the month's cap in US dollars; empty means no cap |
| `ai_timeline_enabled` | `false` | the speech-to-text the desk reads: must be on |
| `RUNDOWN_TOPIC_BATCH` (environment) | off | `on` queues topic page rewrites in OpenVibe.AI's batch class (above) |

Tests: `test/ai-batch-savings.test.js` (the tier each run really ran on is metered on the batch, ordinary and `llm.complete` paths; asked-for batch, no tier, old rows and own keys never count as batch; per kind and model, a 5-run floor, a failed read is an error), `test/rundown-topic-batch.test.js` (topic pages in the batch class: off by default, the kept run id across a restart, one apply, one fallback on expiry or deadline and metered once across a restart, a refused batch, deletes cancelling kept work, a run AI no longer knows, finished rows keeping no input) and `test/rundown.test.js` (filters, the desk on a stubbed AI, topics, episodes, opt-outs, the API and the redirects) and `test/rundown-pictures.test.js` (the picture request and its recorded answers, the 1200×630 upload, one per episode and the reused idempotency key, explicit and minor refusals, the monthly cap, back-off, typed refusals and waits, work still running, the claim fence, paid work counted once, every ask booked before it goes out and one open at a time, unknown outcomes kept under their key, measured and unmeasured costs, and the owner-only settings and remake) and `test/rundown-audiences.test.js` (the four audiences and who may see each, the gathered pages and their counts, a non-public take never reaching the streamer it names, the recording's rule, and deleting). `test/recap-audience.test.js` covers the after-show report's setting.

## The bar: search and filters

The state of a view is its URL: `/rundown?streamer=goosely&topic=drake-and-objectives&when=week&q=baron`. Every
filter is in it, so a view can be shared and the back button works.

| Filter | In the URL | What it does |
|---|---|---|
| the search | `q` | the words, over the take titles, what was said, the desk's quips, the quotes, the episode titles and loglines and the topic names (a phrase in quotes is a phrase) |
| Streamer | `streamer` | one or more names, comma separated |
| Topic | `topic` | one topic's slug |
| When | `when` | `day`, `week` or `month` |
| Show | `show` | `takes`, `episodes` or `topics` (no `show` is the Latest view: takes and episodes) |
| Sort | `sort` | `newest`, `reacted` or `takes` |
| With video | `video=1` | only the takes that jump to a moment |
| Following | `following=1` | only the streamers the reader follows (signed in) |
| Mentions me | `mentions=1` | only the takes that name the reader (signed in, a streamer) |

- `GET /api/rundown/browse?q=&streamer=&topic=&when=&show=&sort=&video=&following=&mentions=` — the results the
  filters ask for, the counts (`"34 takes from 6 streamers"`), and, when nothing matches, the filter to drop and
  the closest topics by name.
- `GET /api/rundown/options` — the lists the pickers show: the streamers who have been talking, the topics (trending
  first).

The words come from the `search_tsv` columns migration `0031_rundown_search.sql` fills (a tsvector per row and a
GIN index, English configuration). A streamer's name is matched by prefix, not by word.

Only the plain front page, a single streamer's page and a single topic's page are indexable. Every filter
combination and every search is `noindex,follow`, with a canonical to the nearest of those, so a crawler never gets
an endless filter space.

### Pictures in chat notices
Live sends `metadata.picture_url` with its `rundown_episode` chat message. Chat and feed consumers can
load that Live URL lazily at 72 px, falling back to the newspaper icon on error. It resolves again on
each open, so a later illustration appears without editing the message; it never redirects to a
non-OpenVibe address, and an episode no longer public returns no picture. Do not persist the redirect.
An episode with a recording asks Media afresh on each open and shows the picture only on its complete Everyone answer
(server/rundown/chat-picture.js): one made public again shows it again, although the stricter answer heard before is
still stored until then; an unknown, stricter or overtaken answer shows none.
