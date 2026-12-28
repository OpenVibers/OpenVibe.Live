# Chat lines use the device voice after the allowance is spent

Live accepts Chat's `engine: browser` speech messages even though they contain no audio file. It queues device speech with the existing line order and volume, respects the browser's gesture lock, and shows a quiet explanation once per person per day.

Deploy this consumer before Chat's companion allowance-pause change. Ordinary audio messages keep their existing playback path.
