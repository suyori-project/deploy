# Multi-provider browser verification

Run `E2E_SUITE=ecosystem ./e2e/run.sh` from the repository root. Select a single browser with `E2E_BROWSER=chromium` or `E2E_BROWSER=firefox`. The runner, browser and test provider share a loopback interface so the same OAuth origin can handle both browser consent and token exchange. HTTPS callbacks terminate in the web container under a temporary test certificate. Keep these fixtures on the isolated Compose network.

## What the tests exercise

Two users sign in through the OIDC fixture. One links AniList, MyAnimeList, Simkl and Trakt. The other has a separate library and serves as the ranking control. The tests use the public API and browser controls to change data. The SQL checks only read state.

The [mapping dataset](./mappings.json) deliberately reuses a TMDB number across Anime and Show and a TVDB number across Anime and Movie. Its offsets map entry-based Anime episodes and season-based tracker history. The browser compares every card with Core's response, opens a related Anime film and checks that adding it affects only the active profile.

The indexer fixtures serve Prowlarr, Torznab and Newznab protocol responses. Core obtains options through the published runner. The [test source](../fixtures/source-peer.mjs) checks the exact torrent, magnet or NZB received and serves a locally generated, byte-range-enabled MP4. The test covers ranking and delivery to the source boundary. It performs no external downloads or live account operations.

## Fixture sources

The synthetic responses use the public [TMDB adapter examples](https://github.com/suyori-project/plugin-metadata-tmdb/tree/c982be9f899f20094ff28dc166c7cba3a8fc7384/tests/fixtures), [TVDB adapter examples](https://github.com/suyori-project/plugin-metadata-tvdb/tree/5734c66458c38a9606247fe2143e4d6b976bd357/tests/fixtures) and [runner protocol examples](https://github.com/suyori-project/plugin-runner/tree/35cb176c81b3c56615962e009dc383fe6606d31d/tests/fixtures). Titles, translations, artwork, episode numbering and tracker accounts are test data. Each run generates its own credentials in the temporary runtime directory. The Playwright reporter omits request data to keep OAuth grants and media URLs out of logs.
