-- phase: expand
-- Evidence for successful staff clones using cross-channel chat and Live-only private notices.
CREATE TABLE ai_clone_staff_audit (
    bot_id bigint PRIMARY KEY,
    channel_user_id bigint NOT NULL,
    actor_user_id bigint NOT NULL,
    actor_role text NOT NULL CHECK (actor_role IN ('admin', 'global_mod')),
    actor_is_owner boolean NOT NULL,
    actor_subject_id text,
    target_kind text NOT NULL CHECK (target_kind IN ('user', 'relay')),
    target_user_id bigint,
    target_subject_id text,
    scope text NOT NULL DEFAULT 'site_wide_chat' CHECK (scope = 'site_wide_chat'),
    outcome text NOT NULL DEFAULT 'created' CHECK (outcome = 'created'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    notice_id uuid UNIQUE,
    notice_state text NOT NULL CHECK (notice_state IN ('available', 'dismissed', 'unresolved')),
    dismissed_at timestamptz,
    CHECK (channel_user_id = actor_user_id),
    CHECK ((target_kind = 'user' AND target_user_id IS NOT NULL AND actor_user_id <> target_user_id)
        OR (target_kind = 'relay' AND target_user_id IS NULL AND target_subject_id IS NULL)),
    CHECK ((target_subject_id IS NULL) = (notice_state = 'unresolved')),
    CHECK ((notice_id IS NULL) = (notice_state = 'unresolved')),
    CHECK ((dismissed_at IS NOT NULL) = (notice_state = 'dismissed'))
);
CREATE INDEX ai_clone_staff_notice_recipient ON ai_clone_staff_audit (target_subject_id, target_user_id, bot_id DESC)
    WHERE notice_state = 'available';
