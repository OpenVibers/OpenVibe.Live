# Live DVR frame previews

`LIVE_DVR_FRAMES_ENABLED=1` adds optional frame discovery to the existing
`/api/vods/:id/live-info` answer only for active public visual recordings. It is
off when unset, in restore drills, or outside the Live Media tenant. It does not
control HLS, VOD access or retention. Leave it off until Media's corresponding
public-object and derivative-byte gates are verified. Deploy/test Media first.

Live's ordinary VOD metadata and playback behavior are unchanged. With the
flag on, a public candidate may use one separate, bounded
`GET /api/v1/live/vods/:id?fresh=1&frames=1` to Media. That thin answer must carry
`x-ov-fresh-read: 1` and `Cache-Control: no-store`, a matching physical VOD ID,
and the exact public active Media object ID. No object-list call, V2 metadata
lookup, joined broadcast ID, or legacy format fallback is used. Concurrent
identical lookups share an in-flight promise, not a positive authorization cache.

The browser uses its existing 20-second DVR poll to refresh the same object's
index. It requests it without credentials, with no cache or redirects, and uses
only canonical same-origin paths for that exact object. The index is usable
for at most 20 seconds from its request. Unknown or unverified range/part,
gaps, expired authority and a source change show time only. Media must enforce
current visibility separately on every index and image request.
