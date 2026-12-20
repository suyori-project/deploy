-- The disputed MAL values must survive a hard stop without a write to MAL.
DO $$
BEGIN
    IF (SELECT count(*) FROM sync_conflicts WHERE NOT resolved) <> 3
       OR (SELECT count(*) FROM sync_conflicts
           WHERE NOT resolved AND plugin_id = 'library_mal' AND
             (field_name, local_value, remote_value) IN (
                ('notes', 'Local choice', 'Remote choice'),
                ('progress_count', '2', '3'),
                ('score_normalized', '80', '90')
             )) <> 3 THEN
        RAISE EXCEPTION 'Expected the three distinct pending fields';
    END IF;
    IF NOT EXISTS (SELECT FROM tracker_sync_snapshots
                   WHERE plugin_id = 'library_mal'
                     AND snapshot_json @> '{"progress_count":1,"score_normalized":70,"notes":"original"}') THEN
        RAISE EXCEPTION 'The disputed tracker advanced its baseline before review';
    END IF;
    -- The independent AniList queue may have acknowledged the local edit.
    -- It must never receive the disputed MAL values before a decision.
    IF NOT EXISTS (SELECT FROM tracker_sync_snapshots
                   WHERE plugin_id = 'library_anilist' AND (
                       snapshot_json @> '{"progress_count":1,"score_normalized":70,"notes":"original"}' OR
                       snapshot_json @> '{"progress_count":2,"score_normalized":80,"notes":"Local choice"}'
                   )) THEN
        RAISE EXCEPTION 'Unexpected independent AniList baseline during review';
    END IF;
END $$;
