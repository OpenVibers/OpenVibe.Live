# Offline robot panel display

Local synthetic Chrome pictures (dark theme), using the actual channel fragment, CSS and embed presenter, a fake status feed and an inert local iframe. No actual robot, account or live site was used.

| Width | Offline | Online |
| --- | --- | --- |
| 390 px | ![Offline 390](offline-390.png) | ![Online 390](online-390.png) |
| 1280 px | ![Offline 1280](offline-1280.png) | ![Online 1280](online-1280.png) |

`node test/bot-offline-ui.test.js` checks the exact ten-minute interval, manual overrides and unknown status. `node test/bot-offline-ui-chrome.test.js` checks both widths and light/dark themes, keyboard and expanded state, online/offline transitions and the video top. Pictures may be recreated with `OV_BOT_OFFLINE_SHOTS` (see the test).

The existing public status feed supplies online state, not historical last-seen data or a robot's display name. The row uses a name supplied with the embed when available, otherwise “Robot”; it shows last seen only after observing the robot online during this visit. Unknown or unavailable status does not guess that the robot is offline.
