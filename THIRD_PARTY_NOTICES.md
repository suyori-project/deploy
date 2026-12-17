# Third-Party Notices

`suyori-project/deploy` is licensed under `Apache-2.0`.

Bundled schemas and validation dependencies:
- `schemas/v1/*.schema.json` — Derived from [`suyori-project/contracts`](https://github.com/suyori-project/contracts) (`MIT OR Apache-2.0`)
- `PyYAML` (`MIT`) — YAML parser used by `scripts/validate_deploy.py`
- `jsonschema` & `referencing` (`MIT`) — Draft 2020-12 JSON Schema validators used in CI
- `yamllint` (`GPL-3.0-or-later`, CI development tool only) — YAML linter
- `postgres:17-alpine` (`PostgreSQL License`) — Container image referenced in Docker Compose examples
