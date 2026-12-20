-- A deferred delivery with no external account on the disposable database.
BEGIN;
INSERT INTO users (user_id, identity_plugin_id, external_subject, username, display_name)
VALUES (gen_random_uuid(), 'identity_oidc', 'probe', 'probe', 'Probe');
INSERT INTO profiles (profile_id, user_id, name)
SELECT gen_random_uuid(), user_id, 'Probe' FROM users WHERE external_subject = 'probe';
INSERT INTO profile_tracker_links
    (profile_id, plugin_id, account_handle, encrypted_tokens_aead, aead_nonce, last_synced_at)
SELECT profile_id, 'library_anilist', 'probe', ''::bytea, ''::bytea, now()
FROM profiles WHERE name = 'Probe';
INSERT INTO canonical_media (canonical_id, domain, primary_title)
VALUES (gen_random_uuid(), 'movie', 'Probe');
INSERT INTO infra_outbox
    (event_id, profile_id, plugin_id, canonical_media_id, topic, payload_json, available_at)
SELECT gen_random_uuid(), profile_id, 'library_anilist', canonical_id, 'tracker', '{}', now() + interval '1 day'
FROM profiles CROSS JOIN canonical_media WHERE name = 'Probe' AND primary_title = 'Probe';
COMMIT;
