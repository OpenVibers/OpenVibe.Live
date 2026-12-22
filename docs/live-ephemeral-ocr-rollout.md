# Live viewer OCR rollout

Deploy [OpenVibe.Vision #377](https://github.com/OpenVibers/OpenVibe.Vision/pull/377) and its TLS proxy upgrade routing before enabling Live's reader. Verify that the deployed Network grants `svc:live` the narrow `vision.text.read` scope on audience `openvibe.vision`. An image-review grant is not enough; never substitute that grant or fall back to anonymous OCR.

Set `LIVE_EPHEMERAL_OCR_URL` to the verified Vision HTTPS/WSS origin or its exact `/api/v1/ocr/ephemeral` endpoint. An existing HTTPS `VISION_URL` or `OV_VISION_URL` is also accepted; HTTP, missing credentials and unavailable readiness leave the reader off. Prefer an explicit URL rather than assuming an HTTP loopback Vision endpoint can be upgraded securely.

Each sample obtains a new authenticated connection and nonce. It requires affirmative no-retention readiness on that connection before capture, checks current source and consent again immediately before sending one bounded JPEG or PNG, then rechecks before publishing any cue. No ping, POST, redirect or other instance's response can authorize an image. Missing, retaining, mixed-release, disconnected and timed-out receivers do not produce a cue. To roll back Vision, end the sockets and disable the Live endpoint configuration; no ordinary Vision OCR path is used as a fallback.

Apply Live migration `0074_agent_ocr_privacy_generation.sql`. Curtain, visibility and lifecycle changes revoke an in-flight sample even after the stream returns to the same public state and when Events is disabled. The sample needs actual native media and a current matched SFU video producer or RTMP publisher. It does not use another feed, an unpublished reservation, or a mirror without a matching local source.
