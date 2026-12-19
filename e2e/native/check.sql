-- The entire database belongs to one isolated run. No user or token data
-- leaves PostgreSQL. Check both stored progress and the delivery decisions.
SELECT
    (SELECT count(*) >= 1 AND bool_and(ssl)
       FROM pg_stat_ssl JOIN pg_stat_activity USING (pid)
      WHERE datname = 'suyori' AND client_addr IS NOT NULL)
    AND (SELECT count(*) = 1 AND bool_and(
            ep.episode_number = 1 AND NOT w.completed AND
            w.position_seconds = 91 AND w.duration_seconds = 100)
        FROM watched_episodes w
        JOIN canonical_episodes ep USING (canonical_episode_id, canonical_media_id))
    AND (SELECT count(*) = 2 FROM idempotency_keys)
    AND (SELECT count(*) = 2 AND bool_and(
            selected_mode IN ('direct_stream', 'direct_redirect')
            AND selected_hw_accel = 'none' AND transform_worker_plugin_id = '')
        FROM playback_traces)
    AND NOT EXISTS (SELECT FROM playback_sessions)
    AND NOT EXISTS (SELECT FROM user_sessions WHERE revoked_at IS NULL);
