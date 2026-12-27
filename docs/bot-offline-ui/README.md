# Offline robot panel display

Pictures of it (dark theme, 390 and 1280 px, offline and online) come from local synthetic Chrome runs, using the actual channel fragment, CSS and embed presenter, a fake status feed and an inert local iframe. No actual robot, account or live site is used. They are not kept in the repository: `OV_BOT_OFFLINE_SHOTS=<folder> node test/bot-offline-ui-chrome.test.js` writes `offline-390.png`, `online-390.png`, `offline-1280.png` and `online-1280.png` there.

`node test/bot-offline-ui.test.js` checks the exact ten-minute interval, manual overrides and unknown status. `node test/bot-offline-ui-chrome.test.js` checks both widths and light/dark themes, keyboard and expanded state, online/offline transitions and the video top. It also checks that a viewer whose panel Bot refuses sees no offline row again, after any redraw or a late status.

The existing public status feed supplies online state, not historical last-seen data or a robot's display name. The row uses a name supplied with the embed when available, otherwise “Robot”; it shows last seen only after observing the robot online during this visit. Unknown or unavailable status does not guess that the robot is offline.
