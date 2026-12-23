#!/usr/bin/env python3
"""Verify transitive dependency pins across Suyori release BOM components."""

from __future__ import annotations

import json
import re
import tomllib
from collections.abc import Iterable
from typing import Any

from bom_fetch import FileFetcher, RemoteFetchError, RootLister

MANIFEST_FILENAMES = (
    "Cargo.toml",
    "contracts.lock",
    "go.mod",
    "package.json",
    "pyproject.toml",
)
SDK_CONTRACTS_LOCK_COMPONENTS = ("sdk-rust", "sdk-go", "sdk-ts", "sdk-python")

ORG_HOST_PREFIX = "github.com/suyori-project/"
COMMIT_RE = re.compile(r"^[0-9a-f]{40}$")
GO_PSEUDO_SHA_RE = re.compile(r"-([0-9a-f]{12})(?:\+incompatible)?$")
PACKAGE_JSON_GIT_RE = re.compile(
    r"(?:git\+)?(?:https://|ssh://git@|git://)github\.com/suyori-project/([A-Za-z0-9._-]+?)(?:\.git)?(?:#([^#\s]+))?$"
)
PACKAGE_JSON_SHORTHAND_RE = re.compile(
    r"^github:suyori-project/([A-Za-z0-9._-]+?)(?:\.git)?(?:#([^#\s]+))?$"
)
PEP508_GIT_RE = re.compile(
    r"git\+(?:https://|ssh://git@)github\.com/suyori-project/([A-Za-z0-9._-]+?)(?:\.git)?(?=[@#;\s]|$)(?:@([^\s#;]+))?"
)
REPO_URL_RE = re.compile(
    r"^(?:git\+)?(?:https://|ssh://git@|git://)github\.com/suyori-project/([A-Za-z0-9._-]+?)(?:\.git)?/?$"
)


def _normalize_repo_url(url: str) -> str | None:
    match = REPO_URL_RE.match(url.strip())
    return match.group(1) if match else None


def _check_pinned_ref(
    owner: str,
    manifest: str,
    label: str,
    dep_repo: str,
    ref: str | None,
    bom_commits: dict[str, str],
) -> tuple[str | None, bool]:
    """Validate one dependency reference. Returns (error_message_or_none, matched)."""
    expected = bom_commits.get(dep_repo)
    if expected is None:
        return (
            f"{owner}/{manifest}: `{label}` references suyori-project/{dep_repo} "
            "which is not pinned in the BOM",
            False,
        )
    if not ref or not COMMIT_RE.match(ref):
        got = ref or "<unpinned>"
        return (
            f"{owner}/{manifest}: `{label}` ({dep_repo}) must pin exact BOM commit "
            f"{expected[:12]} (got `{got}`)",
            False,
        )
    if ref != expected:
        return (
            f"{owner}/{manifest}: `{label}` ({dep_repo}) pin mismatch: "
            f"manifest has {ref[:12]}, BOM pins {expected[:12]}",
            False,
        )
    return None, True


def _iter_cargo_dep_tables(doc: dict[str, Any]) -> Iterable[tuple[str, dict[str, Any]]]:
    for section in ("dependencies", "dev-dependencies", "build-dependencies"):
        if isinstance(doc.get(section), dict):
            yield section, doc[section]
    ws = doc.get("workspace")
    if isinstance(ws, dict) and isinstance(ws.get("dependencies"), dict):
        yield "workspace.dependencies", ws["dependencies"]
    if isinstance(doc.get("target"), dict):
        for cfg, cfg_table in doc["target"].items():
            if not isinstance(cfg_table, dict):
                continue
            for section in ("dependencies", "dev-dependencies", "build-dependencies"):
                if isinstance(cfg_table.get(section), dict):
                    yield f"target.{cfg}.{section}", cfg_table[section]
    if isinstance(doc.get("patch"), dict):
        for patch_url, patch_table in doc["patch"].items():
            if isinstance(patch_table, dict):
                yield f"patch.{patch_url}", patch_table


def check_cargo_toml(
    owner: str,
    text: str,
    bom_commits: dict[str, str],
) -> tuple[list[str], set[str], set[str]]:
    """Validate Cargo.toml git dependencies. Returns (failures, seen_repos, matched_repos)."""
    failures: list[str] = []
    seen_repos: set[str] = set()
    matched_repos: set[str] = set()
    try:
        doc = tomllib.loads(text)
    except tomllib.TOMLDecodeError as err:
        return [f"{owner}/Cargo.toml: invalid TOML: {err}"], seen_repos, matched_repos

    for section, table in _iter_cargo_dep_tables(doc):
        for dep_name, spec in table.items():
            if not isinstance(spec, dict) or not isinstance(spec.get("git"), str):
                continue
            dep_repo = _normalize_repo_url(spec["git"])
            if dep_repo is None:
                continue
            seen_repos.add(dep_repo)
            rev = spec.get("rev") if isinstance(spec.get("rev"), str) else None
            if rev is None:
                alt = spec.get("tag") or spec.get("branch")
                rev = f"{'tag' if spec.get('tag') else 'branch'}={alt}" if alt else None
            err, matched = _check_pinned_ref(
                owner, "Cargo.toml", f"{section}.{dep_name}", dep_repo, rev, bom_commits
            )
            if err:
                failures.append(err)
            elif matched:
                matched_repos.add(dep_repo)
    return failures, seen_repos, matched_repos


def check_contracts_lock(
    owner: str,
    text: str,
    bom_commits: dict[str, str],
    expected_contract_version: str,
) -> list[str]:
    failures: list[str] = []
    try:
        doc = tomllib.loads(text)
    except tomllib.TOMLDecodeError as err:
        return [f"{owner}/contracts.lock: invalid TOML: {err}"]

    repo = doc.get("repository")
    if (_normalize_repo_url(repo) if isinstance(repo, str) else None) != "contracts":
        return [
            f"{owner}/contracts.lock: repository must be "
            f"`https://github.com/suyori-project/contracts` (got `{repo}`)"
        ]
    commit = doc.get("commit") if isinstance(doc.get("commit"), str) else None
    err, _ = _check_pinned_ref(owner, "contracts.lock", "contracts", "contracts", commit, bom_commits)
    if err:
        failures.append(err)
    contract_ver = doc.get("contract_version")
    if contract_ver != expected_contract_version:
        failures.append(
            f"{owner}/contracts.lock: contract_version `{contract_ver}` "
            f"does not match BOM `{expected_contract_version}`"
        )
    return failures


def _extract_go_mod_repo(module_path: str) -> str | None:
    if not module_path.startswith(ORG_HOST_PREFIX):
        return None
    return module_path[len(ORG_HOST_PREFIX) :].split("/", 1)[0]


def check_go_mod(owner: str, text: str, bom_commits: dict[str, str]) -> list[str]:
    failures: list[str] = []
    block_kind: str | None = None
    for raw_line in text.splitlines():
        line = raw_line.split("//", 1)[0].strip()
        if not line:
            continue
        if block_kind is not None:
            if line == ")":
                block_kind = None
                continue
            directive, body = block_kind, line
        elif line.startswith(("require (", "replace (")):
            block_kind = line.split("(", 1)[0].strip()
            continue
        elif line.startswith(("require ", "replace ")):
            directive, body = line.split(None, 1)
        else:
            continue

        if directive == "replace" and "=>" in body:
            lhs_raw, rhs_raw = body.split("=>", 1)
            lhs_parts, target = lhs_raw.strip().split(), rhs_raw.strip().split()
            if not lhs_parts or not target:
                continue
            lhs_repo = _extract_go_mod_repo(lhs_parts[0])
            if len(target) < 2:
                if lhs_repo is not None and lhs_repo != owner:
                    failures.append(
                        f"{owner}/go.mod: `{lhs_parts[0]}` replaces suyori-project/{lhs_repo} "
                        f"with unpinned target `{target[0]}`"
                    )
                continue
            mod_path, version = target[0], target[1]
        else:
            parts = body.split()
            if len(parts) < 2:
                continue
            mod_path, version = parts[0], parts[1]

        dep_repo = _extract_go_mod_repo(mod_path)
        if dep_repo is None or dep_repo == owner:
            continue
        expected = bom_commits.get(dep_repo)
        if expected is None:
            failures.append(
                f"{owner}/go.mod: `{mod_path}` references suyori-project/{dep_repo} "
                "which is not pinned in the BOM"
            )
            continue
        sha_match = GO_PSEUDO_SHA_RE.search(version)
        if not sha_match:
            failures.append(
                f"{owner}/go.mod: `{mod_path}` ({dep_repo}) version `{version}` does not "
                f"pin BOM commit {expected[:12]}"
            )
        elif not expected.startswith(sha_match.group(1)):
            failures.append(
                f"{owner}/go.mod: `{mod_path}` ({dep_repo}) pin mismatch: "
                f"go.mod has {sha_match.group(1)}, BOM pins {expected[:12]}"
            )
    return failures


def check_package_json(owner: str, text: str, bom_commits: dict[str, str]) -> list[str]:
    failures: list[str] = []
    try:
        doc = json.loads(text)
    except json.JSONDecodeError as err:
        return [f"{owner}/package.json: invalid JSON: {err}"]
    if not isinstance(doc, dict):
        return [f"{owner}/package.json: root must be a JSON object"]

    for section in (
        "dependencies",
        "devDependencies",
        "optionalDependencies",
        "peerDependencies",
        "overrides",
    ):
        deps = doc.get(section)
        if not isinstance(deps, dict):
            continue
        for pkg, spec in deps.items():
            if not isinstance(spec, str):
                continue
            match = PACKAGE_JSON_GIT_RE.match(spec.strip()) or PACKAGE_JSON_SHORTHAND_RE.match(
                spec.strip()
            )
            if match:
                err, _ = _check_pinned_ref(
                    owner, "package.json", f"{section}.{pkg}", match.group(1), match.group(2), bom_commits
                )
                if err:
                    failures.append(err)
    return failures


def _check_pyproject_git_table(
    owner: str, section: str, table: dict[str, Any], bom_commits: dict[str, str]
) -> list[str]:
    failures: list[str] = []
    for pkg, spec in table.items():
        if not isinstance(spec, dict) or not isinstance(spec.get("git"), str):
            continue
        dep_repo = _normalize_repo_url(spec["git"])
        if not dep_repo:
            continue
        rev = spec.get("rev") if isinstance(spec.get("rev"), str) else None
        err, _ = _check_pinned_ref(
            owner, "pyproject.toml", f"{section}.{pkg}", dep_repo, rev, bom_commits
        )
        if err:
            failures.append(err)
    return failures


def check_pyproject_toml(owner: str, text: str, bom_commits: dict[str, str]) -> list[str]:
    failures: list[str] = []
    try:
        doc = tomllib.loads(text)
    except tomllib.TOMLDecodeError as err:
        return [f"{owner}/pyproject.toml: invalid TOML: {err}"]

    spec_lists: list[tuple[str, list[Any]]] = []
    project = doc.get("project")
    if isinstance(project, dict):
        if isinstance(project.get("dependencies"), list):
            spec_lists.append(("project.dependencies", project["dependencies"]))
        if isinstance(project.get("optional-dependencies"), dict):
            for group, items in project["optional-dependencies"].items():
                if isinstance(items, list):
                    spec_lists.append((f"project.optional-dependencies.{group}", items))
    if isinstance(doc.get("dependency-groups"), dict):
        for group, items in doc["dependency-groups"].items():
            if isinstance(items, list):
                spec_lists.append((f"dependency-groups.{group}", items))
    for label, items in spec_lists:
        for spec in items:
            if isinstance(spec, str) and (match := PEP508_GIT_RE.search(spec)):
                err, _ = _check_pinned_ref(
                    owner, "pyproject.toml", label, match.group(1), match.group(2), bom_commits
                )
                if err:
                    failures.append(err)

    tool = doc.get("tool")
    if isinstance(tool, dict):
        if isinstance(tool.get("uv"), dict) and isinstance(tool["uv"].get("sources"), dict):
            failures.extend(
                _check_pyproject_git_table(owner, "tool.uv.sources", tool["uv"]["sources"], bom_commits)
            )
        poetry = tool.get("poetry")
        if isinstance(poetry, dict):
            if isinstance(poetry.get("dependencies"), dict):
                failures.extend(
                    _check_pyproject_git_table(
                        owner, "tool.poetry.dependencies", poetry["dependencies"], bom_commits
                    )
                )
            if isinstance(poetry.get("group"), dict):
                for group, gtable in poetry["group"].items():
                    if isinstance(gtable, dict) and isinstance(gtable.get("dependencies"), dict):
                        failures.extend(
                            _check_pyproject_git_table(
                                owner,
                                f"tool.poetry.group.{group}.dependencies",
                                gtable["dependencies"],
                                bom_commits,
                            )
                        )
    return failures


def verify_bom_pins(
    bom_commits: dict[str, str],
    public_plugins: Iterable[str],
    contract_version: str,
    fetch_file: FileFetcher,
    list_root: RootLister | None = None,
) -> list[str]:
    """Verify transitive dependency pins across every BOM component manifest."""
    failures: list[str] = []
    plugin_set = tuple(sorted(public_plugins))

    for name, commit in sorted(bom_commits.items()):
        if not COMMIT_RE.match(commit):
            continue
        if list_root is not None:
            try:
                root_files = list_root(name, commit)
            except RemoteFetchError as err:
                failures.append(str(err))
                continue
            candidates = [f for f in MANIFEST_FILENAMES if f in root_files]
        else:
            candidates = list(MANIFEST_FILENAMES)

        contents: dict[str, str] = {}
        fetch_failed = False
        for filename in candidates:
            try:
                text = fetch_file(name, commit, filename)
            except RemoteFetchError as err:
                failures.append(str(err))
                fetch_failed = True
                break
            if text is not None:
                contents[filename] = text
        if fetch_failed:
            continue

        if name in SDK_CONTRACTS_LOCK_COMPONENTS and "contracts.lock" not in contents:
            failures.append(f"{name}/contracts.lock: missing required contracts lockfile")

        cargo_seen: set[str] = set()
        if "Cargo.toml" in contents:
            cargo_failures, cargo_seen, _ = check_cargo_toml(name, contents["Cargo.toml"], bom_commits)
            failures.extend(cargo_failures)
        elif name == "plugin-runner":
            failures.append("plugin-runner/Cargo.toml: missing required manifest")

        if name == "plugin-runner" and "Cargo.toml" in contents:
            for dep in ("sdk-rust", *plugin_set):
                if dep in bom_commits and dep not in cargo_seen:
                    failures.append(
                        f"plugin-runner/Cargo.toml: missing required dependency on `{dep}` "
                        f"(BOM commit {bom_commits[dep][:12]})"
                    )

        if "contracts.lock" in contents:
            failures.extend(
                check_contracts_lock(name, contents["contracts.lock"], bom_commits, contract_version)
            )
        if "go.mod" in contents:
            failures.extend(check_go_mod(name, contents["go.mod"], bom_commits))
        if "package.json" in contents:
            failures.extend(check_package_json(name, contents["package.json"], bom_commits))
        if "pyproject.toml" in contents:
            failures.extend(check_pyproject_toml(name, contents["pyproject.toml"], bom_commits))

    return failures
