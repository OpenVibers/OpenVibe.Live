# After-show reports (`/recap/:streamId`)

Every stream that ran at least 8 minutes gets a report a couple of minutes after it ends
(`server/recap/recap.js`, job every 2 min, streams that ended in the last 12 h):

- **Grade + headline + summary + moment + tags** — written by the shared LLM (`role: summary`,
  kind `stream_recap`) from the real numbers; template copy when AI is off or the call fails.
- **Numbers** — peak/avg viewers (from `viewer_snapshots`), chat lines and unique chatters, top 5
  chatters (the host excluded), busiest 5-minute window, sound commands, new follows during the
  stream, tips (`transactions` type donation), The Rundown's best takes on the stream (server/rundown), clips + the VOD (from Media).
- **The room, minute by minute** — viewer curve with chat bars, peak marker.
- **Who sees it** — the report follows its stream's Rundown audience: the stricter of the episode's
  own setting and its VOD's visibility (see [rundown.md](rundown.md#the-recording-decides-first)).
  Everyone and Anyone with the link read it; Specific people and Only me are for those people and the
  streamer; `GET /api/recap/:streamId` answers 404 to a reader the episode is not shared with, and a
  list of reports shows Everyone ones plus the streamer's own. The answer carries `mine` and the audience
  as this read decided it, and the report page shows the streamer **Who sees it** with the same Share sheet
  (kind `rundown-episode`) that changes it, and a reader let in by link or by name a chip saying who may see
  it; the streamer's first read registers the share row, as the episode page does. The streamer's answer
  is `private, no-store` even for an Everyone report (only a stranger's copy of one is cached, 120 s); after
  the sheet saves, the page reads the report again past the browser's copy, and only the latest of those
  reads draws, so two quick saves end on the second one's audience.
- Announced in the channel's chat room when it lands. Stored in `stream_recaps` (one JSON row per
  stream). Owner/admin can rebuild it (`POST /api/recap/:id/regenerate`).
- Crawlable: `/recap/:id` gets OG/Twitter meta + Article JSON-LD (`server/seo/pages.js`), so a
  shared link previews with the headline and the VOD thumbnail.
- Pictures are read from OpenVibe.Media each time a report is served (the page, its share picture and
  its Moments card), never from the stored row: Media renames a recording's or clip's pictures when it is
  made private, so a stored name would be blank. Media silent or the recording gone: no picture. The channel's
  list, a report's "more" and the home digest take theirs from the same Media answer that says which reports
  strangers may see (`recap.listPicturesNow`); a list Media gave no pictures for is not kept by a shared cache.
  A report is publicly cacheable only while Media's answer for the picture it sends says Everyone too: one made
  private while the report was read carries a signed private picture (`recap.vodPictureAt`).

API: `GET /api/recap/:streamId` (builds on first view if missing), `GET /api/recap/channel/:username`.
Client: `public/js/recap.js`, `public/css/recap.css`. The home digest's "streamed" chips link to
the latest report with a 📋 button. Test: `node test/recap.test.js`.
