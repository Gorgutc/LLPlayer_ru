"""Install the local LLPlayer bridge from a verified project preimage."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
from typing import NamedTuple


PLUGIN = "./.opencode/bridge-controller"
MODULE = Path(".opencode/bridge-controller")
CONFIG = Path("opencode.jsonc")
TOOLS = tuple("llplayer_bridge_" + name for name in (
    "start", "status", "read", "submit", "hold", "review", "edit", "confirm", "omissions", "correct",
))
CORRECT = "llplayer_bridge_correct"
ORIGINAL_TOOLS = TOOLS[:5]
MANAGED = ("run_managed_whisper", "read_managed_whisper_draft")
RAW = tuple("llplayer_llplayer_" + name for name in (
    "media_probe", "recognition_start", "job_get", "translation_document_read",
    "translation_document_apply", "translation_document_commit", "translation_document_begin",
    "subtitles_document_read", "export_subtitles",
))
LEGACY = frozenset(RAW + MANAGED)
RUNTIME = (
    "index.mjs", "runtime.mjs", "controller.mjs", "journal.mjs", "cpu-route.mjs",
    "gpu-route.mjs", "gpu-provision.mjs", "publish.mjs", "translation-pages.mjs",
    "review.mjs", "review-publication.mjs", "quality.mjs", "asr-omissions.mjs", "package.json",
    "witness-policy.mjs", "witness-window.mjs", "witness-g0.json", "witness-cpu.py", "witness-tiny.mjs",
)
DOCUMENTS = (Path("AGENTS.md"),) + tuple(
    Path(".opencode/skills") / name / "SKILL.md"
    for name in ("llplayer-subtitles", "llplayer-subtitle-review", "llplayer-batch-translation")
)
# References, assets and tools the skill texts link to. They arrive with their directories.
SKILL_SUPPORT = (
    Path(".opencode/skills/llplayer-subtitles/recheck-window.mjs"),
    Path(".opencode/skills/llplayer-subtitle-review/references/preflight.md"),
    Path(".opencode/skills/llplayer-subtitle-review/references/spoken-ru.md"),
    Path(".opencode/skills/llplayer-batch-translation/assets/orchestrator-prompt.md"),
    Path(".opencode/skills/llplayer-batch-translation/assets/receipt-template.md"),
    Path(".opencode/skills/llplayer-batch-translation/references/asr-profile.md"),
    Path(".opencode/skills/llplayer-batch-translation/references/asr-witnesses.md"),
    Path(".opencode/skills/llplayer-batch-translation/references/course-glossary.md"),
    Path(".opencode/skills/llplayer-batch-translation/references/course-runbook.md"),
    Path(".opencode/skills/llplayer-batch-translation/references/glossary-blender.md"),
    Path(".opencode/skills/llplayer-batch-translation/references/runtime-broker.md"),
    Path(".opencode/skills/llplayer-batch-translation/tools/glossary-apply.mjs"),
    Path(".opencode/skills/llplayer-batch-translation/tools/glossary-base.json"),
    Path(".opencode/skills/llplayer-batch-translation/tools/glossary-report.mjs"),
)
SUBTITLE_ENTRYPOINTS = (
    Path(".opencode/skills/llplayer-translate-subtitles/SKILL.md"),
    Path(".opencode/commands/subtitles.md"),
    Path(".opencode/commands/subtitles-whisper-cohere.md"),
)


class InstallError(RuntimeError):
    pass


class Change(NamedTuple):
    relative: Path
    before: bytes | None
    after: bytes


def sha256(data):
    return None if data is None else hashlib.sha256(data).hexdigest()


def absolute(path):
    return Path(os.path.abspath(path))


def checked_node(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    flags = getattr(info, "st_file_attributes", 0)
    if stat.S_ISLNK(info.st_mode) or flags & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise InstallError(f"Refusing link or reparse point: {path}")
    return info


def check_parents(path):
    for directory in reversed(path.parents):
        info = checked_node(directory)
        if info is None or not stat.S_ISDIR(info.st_mode):
            raise InstallError(f"Expected a physical directory: {directory}")


def physical_directory(path):
    check_parents(path)
    info = checked_node(path)
    if info is None or not stat.S_ISDIR(info.st_mode):
        raise InstallError(f"Expected a physical directory: {path}")


def read_file(path, required=True):
    check_parents(path)
    info = checked_node(path)
    if info is None and not required:
        return None
    if info is None or not stat.S_ISREG(info.st_mode):
        raise InstallError(f"Expected a physical file: {path}")
    return path.read_bytes()


def json_object(data, label):
    def unique_fields(items):
        fields = {}
        for key, value in items:
            if key in fields:
                raise InstallError(f"Duplicate JSON field '{key}' in {label}")
            fields[key] = value
        return fields

    value = json.loads(data.decode("utf-8-sig"), object_pairs_hook=unique_fields)
    if not isinstance(value, dict):
        raise InstallError(f"Expected a JSON object in {label}")
    return value


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def tool_permission(tool):
    return {"action": tool, "resource": "*", "effect": "ask" if tool == CORRECT else "allow"}


def tool_policy(tool):
    return {"action": "tool.use", "resource": tool + ":*", "effect": "allow"}


def config_with_controller(data):
    config = json_object(data, CONFIG)
    plugins = config.get("plugins")
    mcp = config.get("mcp")
    if not isinstance(plugins, list) or not all(isinstance(item, str) for item in plugins):
        raise InstallError("Expected the existing plugin list")
    if any(part.replace("\\", "/").rstrip("/").casefold().endswith("/bridge-controller") for part in plugins):
        raise InstallError("Bridge controller is already configured")
    if not isinstance(mcp, dict) or not isinstance(mcp.get("servers"), dict) or "llplayer" not in mcp["servers"]:
        raise InstallError("Existing LLPlayer MCP server is missing")

    permissions = config.get("permissions")
    policies = config.get("policies")
    for name, rules in (("permissions", permissions), ("policies", policies)):
        if not isinstance(rules, list) or not all(isinstance(rule, dict) for rule in rules):
            raise InstallError(f"Expected an existing {name} list")
    if {"action": "llplayer_*", "resource": "*", "effect": "deny"} not in permissions:
        raise InstallError("Existing wildcard permission denial is missing")
    if {"action": "tool.use", "resource": "llplayer_*:*", "effect": "deny"} not in policies:
        raise InstallError("Existing wildcard policy denial is missing")
    if any(rule.get("action") in TOOLS for rule in permissions) or any(
        rule.get("action") == "tool.use" and str(rule.get("resource", "")).split(":", 1)[0] in TOOLS
        for rule in policies
    ):
        raise InstallError("Controller rules already exist without a controller installation")

    config["plugins"] = plugins + [PLUGIN]
    config["permissions"] = [
        rule for rule in permissions
        if rule.get("effect") != "allow" or rule.get("action") not in LEGACY
    ] + [
        {"action": tool, "resource": "*", "effect": "deny"} for tool in MANAGED
    ] + [
        tool_permission(tool) for tool in TOOLS
    ]
    config["policies"] = [
        rule for rule in policies
        if rule.get("action") != "tool.use" or rule.get("effect") != "allow"
        or str(rule.get("resource", "")).split(":", 1)[0] not in LEGACY
    ] + [
        {"action": "tool.use", "resource": tool + ":*", "effect": "deny"} for tool in MANAGED
    ] + [
        tool_policy(tool) for tool in TOOLS
    ]
    return json_bytes(config)


def config_with_upgraded_controller(data):
    """Stage the rule update for an already installed bridge without changing other settings."""
    config = json_object(data, CONFIG)
    plugins = config.get("plugins")
    if not isinstance(plugins, list) or plugins.count(PLUGIN) != 1:
        raise InstallError("Expected exactly one installed LLPlayer bridge plugin")
    permissions = config.get("permissions")
    policies = config.get("policies")
    if not all(isinstance(rules, list) and all(isinstance(rule, dict) for rule in rules)
               for rules in (permissions, policies)):
        raise InstallError("Expected installed permission and policy lists")
    for tool in TOOLS:
        expected_permission, expected_policy = tool_permission(tool), tool_policy(tool)
        existing_permissions = [rule for rule in permissions if rule.get("action") == tool]
        existing_policies = [rule for rule in policies if rule.get("action") == "tool.use"
                             and str(rule.get("resource", "")).split(":", 1)[0] == tool]
        for name, existing, expected, destination in (
            ("permission", existing_permissions, expected_permission, permissions),
            ("policy", existing_policies, expected_policy, policies),
        ):
            if existing == [expected]:
                continue
            if existing or tool in ORIGINAL_TOOLS:
                raise InstallError(f"Installed {name} differs for {tool}")
            destination.append(expected)
    return json_bytes(config)


def optional(project, path):
    """The current bytes of a file whose directory may not exist yet."""
    return None if checked_node(project / path.parent) is None else read_file(project / path, required=False)


def snapshots(source, project, settings, expected_sha256):
    physical_directory(source)
    physical_directory(project)
    physical_directory(project / ".opencode")
    if source == project or source.is_relative_to(project):
        raise InstallError("Controller source must be staged outside the project")
    if checked_node(project / MODULE) is not None:
        raise InstallError("Controller target already exists. Review the existing installation first")

    original_config = read_file(project / CONFIG)
    if sha256(original_config) != expected_sha256:
        raise InstallError("OpenCode configuration differs from the expected preimage SHA-256")
    new_config = config_with_controller(original_config)
    settings_data = read_file(settings)
    json_object(settings_data, settings)
    changes = [Change(MODULE / name, None, read_file(source / name)) for name in RUNTIME]
    changes.append(Change(MODULE / "runtime-settings.json", None, settings_data))
    changes.extend(Change(path, read_file(project / path), read_file(source / "project" / path))
                   for path in DOCUMENTS)
    changes.extend(Change(path, optional(project, path), read_file(source / "project" / path))
                   for path in SKILL_SUPPORT)
    for path in SUBTITLE_ENTRYPOINTS:
        target = project / path
        check_parents(target.parent)
        before = None if checked_node(target.parent) is None else read_file(target, required=False)
        after = read_file(source / "project" / path)
        if before is not None and before != after:
            raise InstallError(f"Subtitle entrypoint already exists with different contents: {path}")
        changes.append(Change(path, before, after))
    changes.append(Change(CONFIG, original_config, new_config))
    return changes


def sync_directory(path):
    if os.name == "nt":
        return
    descriptor = os.open(path, os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def write_backup(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("xb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    sync_directory(path.parent)


def atomic_change(path, before, after):
    check_parents(path)
    if read_file(path, required=False) != before:
        raise InstallError(f"File changed since the installer preflight: {path}")
    if after is None:
        path.unlink()
        return
    mode = checked_node(path)
    descriptor, name = tempfile.mkstemp(dir=path.parent, prefix="." + path.name + ".", suffix=".tmp")
    temporary = Path(name)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(after)
            stream.flush()
            if mode is not None:
                os.chmod(temporary, stat.S_IMODE(mode.st_mode))
            os.fsync(stream.fileno())
        if read_file(path, required=False) != before:
            raise InstallError(f"File changed before replacement: {path}")
        if before is None and os.name == "nt":
            os.rename(temporary, path)
        elif before is None:
            os.link(temporary, path)
        else:
            os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def manifest(project, source, changes):
    return {
        "project": str(project),
        "source": str(source),
        "plugin": PLUGIN,
        "files": {
            change.relative.as_posix(): {
                "beforeSha256": sha256(change.before),
                "installedSha256": sha256(change.after),
            }
            for change in changes
        },
    }


def install(source, project, settings, backup, expected_sha256):
    source, project, settings, backup = map(absolute, (source, project, settings, backup))
    expected_sha256 = expected_sha256.lower()
    if not re.fullmatch(r"[a-f0-9]{64}", expected_sha256):
        raise InstallError("Expected config SHA-256 must be 64 hex digits")
    if backup == project or backup.is_relative_to(project):
        raise InstallError("Backup directory must be outside the live project")
    physical_directory(backup.parent)
    changes = snapshots(source, project, settings, expected_sha256)
    receipt = manifest(project, source, changes)
    backup.mkdir()
    sync_directory(backup.parent)
    for change in changes:
        if change.before is not None:
            write_backup(backup / "before" / change.relative, change.before)
    write_backup(backup / "preflight.json", json_bytes(receipt))
    for change in changes:
        if change.before is not None and read_file(project / change.relative) != change.before:
            raise InstallError(f"Project changed during the backup: {change.relative}")

    applied = []
    created_directories = []
    try:
        check_parents(project / MODULE)
        (project / MODULE).mkdir()
        created_directories.append(MODULE)
        # Shallowest first, so a new directory never waits for its own parent.
        directories = {change.relative.parent for change in changes} - {Path(".")}
        for directory in sorted(directories, key=lambda path: (len(path.parts), path.as_posix())):
            check_parents(project / directory)
            if checked_node(project / directory) is None:
                (project / directory).mkdir()
                created_directories.append(directory)
        for change in changes:
            if change.before != change.after:
                atomic_change(project / change.relative, change.before, change.after)
                applied.append(change)
        for change in changes:
            if sha256(read_file(project / change.relative)) != sha256(change.after):
                raise InstallError(f"Install verification failed: {change.relative}")
        directories = {change.relative.parent for change in changes}
        directories.update(path.parent for path in created_directories)
        for directory in directories:
            sync_directory(project / directory)
        write_backup(backup / "install-receipt.json", json_bytes(receipt))
    except Exception as failure:
        errors = []
        for change in reversed(applied):
            try:
                path = project / change.relative
                if read_file(path, required=False) != change.before:
                    atomic_change(path, change.after, change.before)
            except (InstallError, OSError) as error:
                errors.append(f"{change.relative}: {error}")
        for directory in reversed(created_directories):
            try:
                physical_directory(project / directory)
                (project / directory).rmdir()
            except (InstallError, OSError) as error:
                errors.append(f"{directory}: {error}")
        if errors:
            raise InstallError("Install failed and conflicting changes were left in place: "
                               + "; ".join(errors)) from failure
        raise
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=Path(__file__).parent)
    parser.add_argument("--project", required=True, type=Path)
    parser.add_argument("--runtime-settings", required=True, type=Path)
    parser.add_argument("--backup", required=True, type=Path)
    parser.add_argument("--expected-config-sha256", required=True)
    args = parser.parse_args()
    try:
        install(args.source, args.project, args.runtime_settings, args.backup, args.expected_config_sha256)
    except (InstallError, OSError, ValueError) as error:
        print(f"Controller install failed: {error}", file=sys.stderr)
        return 1
    print(str(absolute(args.backup) / "install-receipt.json"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
