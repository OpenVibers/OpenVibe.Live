# OpenVibe.Live Documentation

How OpenVibe.Live works and how to build on it: going live from your browser or OBS, the WHIP and stream APIs, chat and
moderation, recordings and clips, the dashboard, and running your own copy.

## Getting Started
- [Onboarding Guide](onboarding.md) — New user walkthrough
- [Broadcasting Guide](broadcasting.md) — Stream setup for WebRTC, RTMP, WHIP, and JSMPEG
- [WHIP Ingest API](whip.md) — WHIP endpoint reference, CORS, error codes · [Publishing from a browser](whip.md#publishing-from-a-browser) (static site, no backend)

## Features
- [Chat System](chat-system.md) — Chat features, moderation, popout chat, TTS
- [Vibe Coding](vibe-coding.md) — moved to OpenVibe Chat feeds (openvibe.chat/feeds); what Live answers now
- [VOD & Clips](vods-and-clips.md) — Recordings, DVR seeking, clip creation
- [API Tokens](api-tokens.md) — Bot/integration authentication
- [The Rundown](rundown.md) — What streamers talked about, written up: topics, takes in their own words, episodes; who sees it, and deleting it (replaced the Arena, 2026-10-19)

## Streamer Tools
- [Dashboard](dashboard.md) — Streamer dashboard features: emotes, rewards, chat logs, media management
- [Restreaming](restreaming.md) — ffmpeg restreams (RTMP/RTMPS/SRT) and the RobotStreamer passthrough: latency, live acknowledgement, error relay, lifecycle
- [Restream Branding](restream-branding.md) — Channel branding for the restream targets

## Architecture
- [System Overview](architecture.md) — Server components, protocols, data flow
- [The Media Plane](media-plane.md) — WHIP and WHEP streams that go on while Live restarts (`LIVE_MEDIA_PLANE`, off by default): the cut, restarts, upgrades, server setup and the way back
