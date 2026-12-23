# Third-Party Notices

`suyori-project/deploy` is licensed under `Apache-2.0`.

Bundled schemas and validation dependencies:
- `schemas/v1/*.schema.json` — Derived from [`suyori-project/contracts`](https://github.com/suyori-project/contracts) (`MIT OR Apache-2.0`)
- `PyYAML` (`MIT`) — YAML parser used by `scripts/validate_deploy.py`
- `jsonschema` & `referencing` (`MIT`) — Draft 2020-12 JSON Schema validators used in CI
- `yamllint` (`GPL-3.0-or-later`, CI development tool only) — YAML linter
- `postgres:17-alpine` (`PostgreSQL License`) — Container image referenced in Docker Compose examples

## Browser and native tests

The [lockfile](./e2e/tests/package-lock.json) records exact versions. The test container installs Playwright, Playwright Core and Playwright Test 1.66.1, and TypeScript 5.9.3 (Apache-2.0). Node type definitions and undici-types use MIT. The Playwright browser image, its browser binaries and the Node.js fixture image retain their upstream licenses.

The fixture generator uses locally installed FFmpeg, Fontconfig and DejaVu Sans under their respective licenses. It generates test video, audio and a font attachment at runtime. No generated media or font binaries are distributed in this repository.

The [interoperability test container](./e2e/interop/clients/) installs [rclone](https://github.com/rclone/rclone) (MIT), [Jellyfin API Client Python](https://github.com/iwalton3/jellyfin-apiclient-python) (GPLv3) and Debian FFmpeg with GPL components. The [hashed Python dependencies](./e2e/interop/clients/requirements.txt) also include requests and websocket-client (Apache-2.0), urllib3 and charset-normalizer (MIT), idna (BSD-3-Clause) and certifi (MPL-2.0). These tools run only in the test environment.

The native tests fetch [client-core](https://github.com/suyori-project/client-core) (MIT OR Apache-2.0), [client-desktop](https://github.com/suyori-project/client-desktop) and [client-android](https://github.com/suyori-project/client-android) (both GPL-3.0-or-later) at the revisions in the [bill of materials](./bom/v1.0.0.yaml). Their source, generated bindings and build outputs stay in the temporary test directory. The test uses the host's x265 encoder through FFmpeg.

The SDK interoperability tests fetch [sdk-rust](https://github.com/suyori-project/sdk-rust), [sdk-go](https://github.com/suyori-project/sdk-go), [sdk-ts](https://github.com/suyori-project/sdk-ts), and [sdk-python](https://github.com/suyori-project/sdk-python) (all `MIT OR Apache-2.0`) at the revisions in the [bill of materials](./bom/v1.0.0.yaml) inside a temporary test directory.

The examples reference the [Fribb anime mapping dataset](https://github.com/Fribb/anime-lists) at a pinned revision. Review the dataset's upstream terms before redistributing a cache.
