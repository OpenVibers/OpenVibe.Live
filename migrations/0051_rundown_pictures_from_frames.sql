-- phase: migrate
-- The Rundown's episode pictures are made from the stream's own frames as well as AI art (12-12, the owner: "it should use
-- a variety of frames that it deems interesting combined together with the ai image generation tools"). None had been
-- made: 71 failed for want of an image route ("no route default.image") and 6 were refused for words about a minor,
-- which now get the frames. They go back in line once; an episode that is gone and an explicit refusal stay as they are.
UPDATE rundown_pictures
SET status = 'pending', attempts = 0, idem_key = NULL, next_attempt_at = ov_now(), error = NULL, updated_at = ov_now()
WHERE (status = 'failed' AND COALESCE(error, '') <> 'the episode is gone')
   OR (status = 'refused' AND error LIKE 'minor:%');
