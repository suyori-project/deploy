-- All data was created through browser, tracker or public API operations.
DO $$
DECLARE
    owner_profile uuid;
    series uuid;
    film uuid;
BEGIN
    SELECT profile_id INTO STRICT owner_profile FROM profile_tracker_links WHERE plugin_id = 'library_mal';
    SELECT canonical_id INTO STRICT series FROM canonical_media WHERE primary_title = 'The Tide Almanac';
    SELECT canonical_id INTO STRICT film FROM canonical_media WHERE primary_title = 'The Tide Almanac Returns';

    IF (SELECT count(*) FROM profile_tracker_links WHERE profile_id = owner_profile
        AND last_synced_at IS NOT NULL AND octet_length(encrypted_tokens_aead) > 16) <> 4
       OR EXISTS (SELECT FROM tracker_oauth_states) THEN
        RAISE EXCEPTION 'Tracker link or single-use callback cleanup failed';
    END IF;
    IF (SELECT count(*) FROM sync_conflicts WHERE profile_id = owner_profile
        AND canonical_media_id = series AND resolved AND resolved_at IS NOT NULL
        AND remote_entry_json IS NULL) <> 3 OR EXISTS (SELECT FROM sync_conflicts WHERE NOT resolved) THEN
        RAISE EXCEPTION 'Conflict decisions were not persisted and cleared';
    END IF;
    IF NOT EXISTS (SELECT FROM library_entries WHERE profile_id = owner_profile
        AND canonical_media_id = series AND progress_count = 3
        AND score_normalized = 90 AND notes = 'Local choice')
       OR (SELECT count(*) FROM tracker_sync_snapshots WHERE profile_id = owner_profile
           AND canonical_media_id = series AND plugin_id IN ('library_mal', 'library_anilist')
           AND snapshot_json @> '{"progress_count":3,"score_normalized":90,"notes":"Local choice"}') <> 2 THEN
        RAISE EXCEPTION 'Library and tracker baselines did not converge';
    END IF;
    IF (SELECT count(*) FROM library_entries WHERE profile_id = owner_profile) <> 3
       OR (SELECT count(*) FROM library_entries WHERE profile_id <> owner_profile) <> 1
       OR NOT EXISTS (SELECT FROM library_entries WHERE profile_id <> owner_profile
                      AND canonical_media_id = film AND status = 'plan_to_watch') THEN
        RAISE EXCEPTION 'Owner library isolation failed';
    END IF;
    IF (SELECT count(*) FROM canonical_media) <> 10
       OR (SELECT count(*) FROM media_relations WHERE source_plugin_id = 'metadata_anilist') <> 4
       OR (SELECT count(*) FROM media_ingestion WHERE jsonb_array_length(sources) >= 2) < 5
       OR (SELECT count(DISTINCT canonical_id) FROM media_external_ids
           WHERE (provider, external_value) IN (('tmdb', '1399'), ('tvdb', '71'))) <> 3 THEN
        RAISE EXCEPTION 'Canonical metadata, aliases or Anime relation targets crossed domains';
    END IF;
    IF (SELECT count(*) FROM watched_episodes w JOIN canonical_episodes e
        USING (canonical_media_id, canonical_episode_id)
        WHERE w.profile_id = owner_profile AND w.completed AND e.metadata_plugin_id = 'metadata_tvdb'
          AND e.season_number = 1 AND e.episode_number IN (1, 2)) <> 2
       OR NOT EXISTS (SELECT FROM canonical_episodes WHERE canonical_media_id = series
                      AND metadata_plugin_id = 'metadata_anidb' AND episode_number = 1
                      AND kind = 'regular' AND runtime_seconds = 1500) THEN
        RAISE EXCEPTION 'Provider episode coordinates were not preserved';
    END IF;
    IF (SELECT count(*) FROM tracker_sync_snapshots t JOIN canonical_media m
        ON t.canonical_media_id = m.canonical_id WHERE t.profile_id = owner_profile
           AND m.domain = 'movie' AND t.plugin_id IN ('library_trakt', 'library_simkl')
           AND t.snapshot_json @> '{"status":"completed","score_normalized":90}') <> 2
       OR NOT EXISTS (SELECT FROM library_entries l JOIN canonical_media m
                   ON l.canonical_media_id = m.canonical_id WHERE l.profile_id = owner_profile
                   AND m.domain = 'movie' AND l.status = 'completed' AND l.score_normalized = 90) THEN
        RAISE EXCEPTION 'Movie history or rating did not survive Show progress';
    END IF;
    IF EXISTS (SELECT FROM playback_sessions) THEN
        RAISE EXCEPTION 'Playback sessions left after navigation: %',
            (SELECT count(*) FROM playback_sessions);
    END IF;
    IF EXISTS (SELECT FROM infra_outbox WHERE completed_at IS NULL) THEN
        RAISE EXCEPTION 'Tracker deliveries still pending: %',
            (SELECT count(*) FROM infra_outbox WHERE completed_at IS NULL);
    END IF;
END $$;
