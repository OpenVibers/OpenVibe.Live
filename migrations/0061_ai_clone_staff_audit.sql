-- phase: expand
-- Evidence for successful staff clones that used cross-channel chat. No chatbot content or provider data.
CREATE TABLE ai_clone_staff_audit (
    bot_id bigint PRIMARY KEY,
    channel_user_id bigint NOT NULL,
    actor_user_id bigint NOT NULL,
    actor_role text NOT NULL CHECK (actor_role IN ('admin', 'global_mod')),
    actor_is_owner boolean NOT NULL,
    actor_subject_id text,
    target_user_id bigint NOT NULL,
    target_subject_id text,
    scope text NOT NULL DEFAULT 'site_wide_chat' CHECK (scope = 'site_wide_chat'),
    outcome text NOT NULL DEFAULT 'created' CHECK (outcome = 'created'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    notice_state text NOT NULL CHECK (notice_state IN ('pending', 'attempting', 'unresolved', 'not_sent', 'unknown', 'skipped', 'sent')),
    notice_at timestamptz,
    CHECK (channel_user_id = actor_user_id AND actor_user_id <> target_user_id),
    CHECK (target_subject_id IS NOT NULL OR notice_state = 'unresolved')
);
