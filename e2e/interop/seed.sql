-- Bulk rows exercise cursor traversal. Only the signed-in operator owns them.
BEGIN;
CREATE TEMP TABLE gate_owner AS
SELECT DISTINCT profile_id FROM library_entries;
DO $$
BEGIN
  IF (SELECT count(*) FROM gate_owner) <> 1 THEN
    RAISE EXCEPTION 'Expected one profile with a synced library';
  END IF;
END $$;
WITH films AS (
    INSERT INTO canonical_media(canonical_id, domain, primary_title)
    SELECT gen_random_uuid(), 'movie', 'Feature ' || n FROM generate_series(1, 203) n
    RETURNING canonical_id
)
INSERT INTO library_entries(profile_id, canonical_media_id, status)
SELECT profile_id, canonical_id, 'paused' FROM films CROSS JOIN gate_owner;
WITH film AS (
    INSERT INTO canonical_media(canonical_id, domain, primary_title)
    VALUES (gen_random_uuid(), 'movie', 'Sample Film')
    RETURNING canonical_id
)
INSERT INTO library_entries(profile_id, canonical_media_id, status, updated_at)
SELECT profile_id, canonical_id, 'paused', '2020-01-01' FROM film CROSS JOIN gate_owner;
WITH show AS (
    INSERT INTO canonical_media(canonical_id, domain, primary_title, total_episodes)
    VALUES (gen_random_uuid(), 'show', 'Season Story', 2)
    RETURNING canonical_id
), episodes AS (
    INSERT INTO canonical_episodes(canonical_episode_id, canonical_media_id, kind, season_number, episode_number)
    SELECT gen_random_uuid(), canonical_id, 'regular', season, 1
    FROM show CROSS JOIN generate_series(1, 2) AS season
)
INSERT INTO library_entries(profile_id, canonical_media_id, status)
SELECT profile_id, canonical_id, 'watching' FROM show CROSS JOIN gate_owner;
COMMIT;
