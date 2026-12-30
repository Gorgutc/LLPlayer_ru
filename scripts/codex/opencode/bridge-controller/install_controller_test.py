"""Regression tests for the staged LLPlayer bridge installer."""

import hashlib
import importlib.util
import json
from pathlib import Path
import stat
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


location = Path(__file__).with_name("install-controller.py")
module_spec = importlib.util.spec_from_file_location("llplayer_bridge_installer", location)
installer = importlib.util.module_from_spec(module_spec)
module_spec.loader.exec_module(installer)


RECHECK = Path(".opencode/skills/llplayer-subtitles/recheck-window.mjs")
SUBTITLE_SKILL = Path(".opencode/skills/llplayer-translate-subtitles/SKILL.md")
SUBTITLE_COMMAND = Path(".opencode/commands/subtitles.md")
PAIR_COMMAND = SUBTITLE_COMMAND.with_name("subtitles-whisper-cohere.md")
SUBTITLE_ENTRYPOINTS = {
    SUBTITLE_SKILL: b"subtitle workflow\n",
    SUBTITLE_COMMAND: b"subtitle command\n",
    PAIR_COMMAND: b"sequential pair\n",
}


class InstallTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.source = self.root / "source"
        self.project = self.root / "project"
        self.settings = self.root / "trusted-runtime.json"
        self.backup = self.root / "backup"
        self.root_rule = {"action": "llplayer_*", "resource": "*", "effect": "deny"}
        self.other_rule = {"action": "other_tool", "resource": "repo", "effect": "allow"}
        self.root_policy = {"action": "tool.use", "resource": "llplayer_*:*", "effect": "deny"}
        self.other_policy = {"action": "tool.use", "resource": "other_tool:*", "effect": "allow"}
        self.config = {
            "$schema": "https://example.test/schema.json",
            "plugins": ["./.opencode/managed-whisper", "./.opencode/llplayer-mcp/adapter"],
            "mcp": {"servers": {
                "llplayer": {"type": "local", "command": ["existing.exe"], "environment": {"keep": "yes"}},
                "other": {"type": "local", "command": ["other.exe"]},
            }},
            "permissions": [self.root_rule, self.other_rule] + [
                {"action": tool, "resource": "*", "effect": "allow"} for tool in installer.RAW + installer.MANAGED
            ],
            "policies": [self.root_policy, self.other_policy] + [
                {"action": "tool.use", "resource": tool + ":*", "effect": "allow"}
                for tool in installer.RAW + installer.MANAGED
            ],
            "unrelated": {"mode": "preserve"},
        }
        self.original_config = self.write(self.project / installer.CONFIG, installer.json_bytes(self.config))
        self.settings_bytes = self.write(self.settings, b'{"ordinaryDiscovery":"trusted"}\n')
        for name in installer.RUNTIME:
            self.write(self.source / name, name.encode("utf-8"))
        self.write(self.source / "internal-test.test.mjs", b"keep out of runtime")
        for path in installer.DOCUMENTS:
            self.write(self.project / path, b"old\r\n")
            self.write(self.source / "project" / path, b"new\n")
        for path in installer.SKILL_SUPPORT:
            self.write(self.source / "project" / path, path.name.encode("utf-8"))
        # A test next to the tools is not part of the install and must stay out of the project.
        self.write(self.source / "project/.opencode/skills/llplayer-batch-translation/test/glossary-tools.test.mjs", b"decoy test")
        for path, contents in SUBTITLE_ENTRYPOINTS.items():
            self.write(self.source / "project" / path, contents)
        self.write(self.source / "project/.opencode/commands/unrelated.md", b"not part of the install")

    @staticmethod
    def write(path, contents):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(contents)
        return contents

    def run_install(self, expected=None):
        return installer.install(
            self.source, self.project, self.settings, self.backup,
            expected or hashlib.sha256(self.original_config).hexdigest(),
        )

    def test_installs_only_allowlisted_files_and_keeps_existing_mcp_and_rules(self):
        receipt = self.run_install()
        std = self.project / installer.MODULE
        self.assertEqual({file.name for file in std.iterdir()},
                         set(installer.RUNTIME) | {"runtime-settings.json"})
        self.assertEqual((std / "runtime-settings.json").read_bytes(), self.settings_bytes)
        installed = json.loads((self.project / installer.CONFIG).read_bytes())
        self.assertEqual(installed["mcp"], self.config["mcp"])
        self.assertEqual(installed["unrelated"], self.config["unrelated"])
        self.assertEqual(installed["plugins"], self.config["plugins"] + [installer.PLUGIN])
        self.assertEqual(installed["permissions"][:2], self.config["permissions"][:2])
        self.assertEqual(installed["policies"][:2], self.config["policies"][:2])
        self.assertEqual([item["action"] for item in installed["permissions"] if item["effect"] == "allow"],
                         ["other_tool", *(tool for tool in installer.TOOLS if tool != installer.CORRECT)])
        self.assertEqual([item["action"] for item in installed["permissions"] if item["effect"] == "ask"],
                         [installer.CORRECT])
        self.assertEqual([item["resource"] for item in installed["policies"] if item["effect"] == "allow"],
                         ["other_tool:*", *(tool + ":*" for tool in installer.TOOLS)])
        self.assertEqual([item["action"] for item in installed["permissions"] if item["effect"] == "deny"],
                         ["llplayer_*", *installer.MANAGED])
        self.assertEqual([item["resource"] for item in installed["policies"] if item["effect"] == "deny"],
                         ["llplayer_*:*", *(tool + ":*" for tool in installer.MANAGED)])
        self.assertEqual((self.backup / "before" / installer.CONFIG).read_bytes(), self.original_config)
        for path in installer.DOCUMENTS:
            self.assertEqual((self.backup / "before" / path).read_bytes(), b"old\r\n")
            self.assertEqual((self.project / path).read_bytes(), b"new\n")
        self.assertEqual(json.loads((self.backup / "install-receipt.json").read_bytes()), receipt)
        for path, hashes in receipt["files"].items():
            self.assertEqual(installer.sha256((self.project / path).read_bytes()), hashes["installedSha256"])

    def test_installs_the_recheck_skill_runner(self):
        receipt = self.run_install()
        self.assertEqual((self.project / RECHECK).read_bytes(), b"recheck-window.mjs")
        self.assertIn(RECHECK.as_posix(), receipt["files"])

    def test_installs_cpu_adapters_and_policy_without_models_or_local_bindings(self):
        self.write(self.source / "bindings.json", b"private paths")
        self.write(self.source / "model.safetensors", b"private weights")
        receipt = self.run_install()
        folder = self.project / installer.MODULE
        for name in ("witness-policy.mjs", "witness-window.mjs", "witness-g0.json",
                     "witness-cpu.py", "witness-tiny.mjs"):
            self.assertTrue((folder / name).is_file(), name)
        guide = ".opencode/skills/llplayer-batch-translation/references/asr-witnesses.md"
        self.assertIn(guide, receipt["files"])
        self.assertFalse((folder / "bindings.json").exists())
        self.assertFalse((folder / "model.safetensors").exists())

    def test_refuses_to_replace_a_conflicting_pair_command_before_any_write(self):
        command = self.project / PAIR_COMMAND
        self.write(command, b"custom")
        with self.assertRaisesRegex(installer.InstallError, "already exists"):
            self.run_install()
        self.assertEqual(command.read_bytes(), b"custom")
        self.assertFalse((self.project / SUBTITLE_COMMAND).exists())
        self.assertFalse(self.backup.exists())

    def test_installs_skill_support_into_new_directories(self):
        tools = Path(".opencode/skills/llplayer-batch-translation/tools")
        self.assertFalse((self.project / tools).exists())
        receipt = self.run_install()
        for path in installer.SKILL_SUPPORT:
            self.assertEqual((self.project / path).read_bytes(), path.name.encode("utf-8"))
            self.assertIsNone(receipt["files"][path.as_posix()]["beforeSha256"])
        self.assertFalse((self.project / ".opencode/skills/llplayer-batch-translation/test").exists())

    def test_installs_only_the_subtitle_entrypoints_into_new_directories(self):
        for path in SUBTITLE_ENTRYPOINTS:
            self.assertFalse((self.project / path.parent).exists())
        receipt = self.run_install()
        for path, contents in SUBTITLE_ENTRYPOINTS.items():
            self.assertEqual((self.project / path).read_bytes(), contents)
            self.assertEqual(receipt["files"][path.as_posix()], {
                "beforeSha256": None,
                "installedSha256": installer.sha256(contents),
            })
        self.assertFalse((self.project / ".opencode/commands/unrelated.md").exists())

    def test_refuses_to_replace_a_conflicting_subtitle_command(self):
        command = self.project / SUBTITLE_COMMAND
        self.write(command, b"custom subtitle command\n")
        with self.assertRaisesRegex(installer.InstallError, "already exists"):
            self.run_install()
        self.assertEqual(command.read_bytes(), b"custom subtitle command\n")
        self.assertFalse((self.project / SUBTITLE_SKILL.parent).exists())
        self.assertFalse(self.backup.exists())

    def test_keeps_identical_subtitle_entrypoints_without_rewriting_them(self):
        for path, contents in SUBTITLE_ENTRYPOINTS.items():
            self.write(self.project / path, contents)
        with patch.object(installer, "atomic_change", wraps=installer.atomic_change) as change:
            self.run_install()
        changed_paths = {call.args[0] for call in change.call_args_list}
        for path, contents in SUBTITLE_ENTRYPOINTS.items():
            self.assertNotIn(self.project / path, changed_paths)
            self.assertEqual((self.project / path).read_bytes(), contents)

    def test_requires_expected_config_preimage_before_touching_anything(self):
        with self.assertRaisesRegex(installer.InstallError, "expected preimage"):
            self.run_install("0" * 64)
        self.assertFalse(self.backup.exists())
        self.assertFalse((self.project / installer.MODULE).exists())

    def test_upgrade_adds_only_missing_tools_and_asks_for_a_published_correction(self):
        updated = json.loads(installer.config_with_controller(self.original_config))
        old_tools = set(installer.TOOLS[:5])
        updated["permissions"] = [rule for rule in updated["permissions"] if
                                  rule["action"] not in set(installer.TOOLS) - old_tools]
        updated["policies"] = [rule for rule in updated["policies"] if
                               rule["resource"].split(":", 1)[0] not in set(installer.TOOLS) - old_tools]
        upgrade = json.loads(installer.config_with_upgraded_controller(installer.json_bytes(updated)))
        for key in updated.keys() - {"permissions", "policies"}:
            self.assertEqual(upgrade[key], updated[key])
        self.assertEqual(upgrade["permissions"][:len(updated["permissions"])], updated["permissions"])
        self.assertEqual(upgrade["policies"][:len(updated["policies"])], updated["policies"])
        self.assertIn({"action": installer.CORRECT, "resource": "*", "effect": "ask"}, upgrade["permissions"])
        self.assertEqual(json.loads(installer.config_with_upgraded_controller(installer.json_bytes(upgrade))), upgrade)
        for rule in upgrade["permissions"]:
            if rule["action"] == installer.CORRECT:
                rule["effect"] = "allow"
        with self.assertRaisesRegex(installer.InstallError, "permission"):
            installer.config_with_upgraded_controller(installer.json_bytes(upgrade))

    def test_refuses_preexisting_controller_even_if_only_an_empty_directory(self):
        (self.project / installer.MODULE).mkdir()
        with self.assertRaisesRegex(installer.InstallError, "target already exists"):
            self.run_install()
        self.assertFalse(self.backup.exists())

    def test_rejects_a_reparse_point_instead_of_following_it(self):
        target = self.project / installer.MODULE
        target.parent.mkdir(exist_ok=True)
        try:
            target.symlink_to(self.source, target_is_directory=True)
        except OSError:
            self.skipTest("This environment does not permit symlink creation")
        with self.assertRaisesRegex(installer.InstallError, "link or reparse point"):
            self.run_install()
        self.assertFalse(self.backup.exists())

    def test_windows_reparse_attribute_is_rejected_even_for_a_directory(self):
        with patch.object(Path, "lstat", return_value=SimpleNamespace(
            st_mode=stat.S_IFDIR, st_file_attributes=stat.FILE_ATTRIBUTE_REPARSE_POINT,
        )):
            with self.assertRaisesRegex(installer.InstallError, "link or reparse point"):
                installer.checked_node(self.project / installer.MODULE)

    def test_rollback_preserves_preimages_when_config_replacement_fails(self):
        real_change = installer.atomic_change

        def reject_config(path, before, after):
            if path == self.project / installer.CONFIG:
                raise OSError("injected replacement failure")
            return real_change(path, before, after)

        with patch.object(installer, "atomic_change", side_effect=reject_config):
            with self.assertRaisesRegex(OSError, "injected replacement"):
                self.run_install()
        self.assertFalse((self.project / installer.MODULE).exists())
        self.assertEqual((self.project / installer.CONFIG).read_bytes(), self.original_config)
        for path in installer.DOCUMENTS:
            self.assertEqual((self.project / path).read_bytes(), b"old\r\n")
        self.assertFalse((self.project / RECHECK).exists())
        self.assertFalse((self.project / Path(".opencode/skills/llplayer-batch-translation/tools")).exists())
        for path in SUBTITLE_ENTRYPOINTS:
            self.assertFalse((self.project / path.parent).exists())
        self.assertTrue((self.backup / "preflight.json").exists())
        self.assertFalse((self.backup / "install-receipt.json").exists())

    def test_rollback_does_not_overwrite_concurrent_changes(self):
        real_change = installer.atomic_change
        document = self.project / installer.DOCUMENTS[0]

        def edit_document_then_reject(path, before, after):
            if path == self.project / installer.CONFIG:
                document.write_bytes(b"concurrent edit")
                raise OSError("injected replacement failure")
            return real_change(path, before, after)

        with patch.object(installer, "atomic_change", side_effect=edit_document_then_reject):
            with self.assertRaisesRegex(installer.InstallError, "conflicting changes were left"):
                self.run_install()
        self.assertEqual(document.read_bytes(), b"concurrent edit")
        self.assertFalse((self.project / installer.MODULE).exists())
        self.assertEqual((self.project / installer.CONFIG).read_bytes(), self.original_config)
        for path in installer.DOCUMENTS[1:]:
            self.assertEqual((self.project / path).read_bytes(), b"old\r\n")


if __name__ == "__main__":
    unittest.main()
