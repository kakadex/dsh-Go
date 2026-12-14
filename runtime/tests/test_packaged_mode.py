#!/usr/bin/env python3
"""runtime/lib/rtbuild.py permission bits: a host without POSIX bits still packs runnable shims.

Windows has no POSIX permission bits, so `os.stat().st_mode` there reports 0o666
for every file. Packing straight from it made r16 ship
`usr/local/lib/node_modules/pnpm/bin/pnpm.mjs` as 0644, and `dsh plugin add`
then failed with `spawn pnpm EACCES` on the phone even though the engine booted.

The expectations below were read from the real pnpm 11.28.5 registry tarball
(454 files) and from the r16 artifact on the affected device.
"""

import importlib.util
from pathlib import Path
import sys
import unittest


RUNTIME = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("rtbuild", RUNTIME / "lib/rtbuild.py")
RTBUILD = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = RTBUILD
SPEC.loader.exec_module(RTBUILD)

# What Windows reports for every regular file: the read-only attribute in the
# owner-write bit, never a POSIX execute bit.
WINDOWS_FILE_MODE = 0o666
POSIX_PLAIN_MODE = 0o644
POSIX_EXEC_MODE = 0o755


def mode(name, content, host_mode=WINDOWS_FILE_MODE):
    return RTBUILD.packaged_mode(name, host_mode, content)


class PackagedModeTest(unittest.TestCase):
    def test_posix_host_bits_decide_alone(self):
        self.assertEqual(mode("bin/pnpm.mjs", b"plain", POSIX_EXEC_MODE), POSIX_EXEC_MODE)
        self.assertEqual(mode("bin/pnpm.mjs", b"#!/usr/bin/env node\n", POSIX_PLAIN_MODE), POSIX_EXEC_MODE)
        self.assertEqual(mode("package.json", b"{}\n", POSIX_PLAIN_MODE), POSIX_PLAIN_MODE)

    def test_shebang_script_is_executable_whatever_the_host_reports(self):
        self.assertEqual(mode("dist/pnpm.mjs", b"#!/usr/bin/env node\n"), POSIX_EXEC_MODE)
        self.assertEqual(mode("a/run", b"#!/bin/sh\n"), POSIX_EXEC_MODE)

    def test_plain_file_stays_unexecutable(self):
        for content in (b"{\n", b"", b"#", b"\n#", b"@ECHO off\r\n"):
            with self.subTest(content=content):
                self.assertEqual(mode("data.txt", content), POSIX_PLAIN_MODE)
        self.assertEqual(RTBUILD.packaged_mode("data.txt", WINDOWS_FILE_MODE, None), POSIX_PLAIN_MODE)

    def test_reactivation_points_of_r16_are_all_executable(self):
        """The four entry points whose 0644 made `dsh plugin add` fail with EACCES,
        plus the shims the pnpm tarball also ships 0755."""
        shims = {
            "bin/pnpm.mjs": b"#!/usr/bin/env node\n",
            "bin/pnpx.mjs": b"#!/usr/bin/env node\n",
            "bin/pnpm.cjs": b"#!/usr/bin/env node\n",
            "bin/pnpx.cjs": b"#!/usr/bin/env node\n",
            "dist/node_modules/.bin/node-gyp": b"#!/usr/bin/env node\n",
            "dist/node_modules/.bin/semver": b"#!/usr/bin/env node\n",
            "dist/node-gyp-bin/node-gyp": b"#!/bin/sh\n",
            "dist/node_modules/node-gyp/gyp/gyp": b"#!/bin/sh\n",
        }
        for name, content in shims.items():
            with self.subTest(shim=name):
                self.assertEqual(mode(name, content), POSIX_EXEC_MODE)

    def test_windows_helpers_follow_the_tarball_not_a_guess(self):
        # `.bat`/`.cmd` run through cmd.exe and carry no shebang, so a host
        # without POSIX bits needs the suffix rule; `.ps1` is shipped 0644.
        self.assertEqual(mode("dist/node-gyp-bin/node-gyp.cmd", b"@ECHO off\r\n"), POSIX_EXEC_MODE)
        self.assertEqual(mode("dist/node_modules/node-gyp/gyp/gyp.bat", b"@ECHO off\r\n"), POSIX_EXEC_MODE)
        self.assertEqual(mode("bin/pnpm.ps1", b"#!/usr/bin/env pwsh\n"), POSIX_EXEC_MODE)
        self.assertEqual(mode("bin/pnpm.ps1", b"param()\n"), POSIX_PLAIN_MODE)

    def test_directories_are_not_forced_executable(self):
        self.assertEqual(mode("bin", b"", 0o700), POSIX_EXEC_MODE)


class AddTreeWiringTest(unittest.TestCase):
    """`add_tree` must ask `packaged_mode`, not read `st_mode` on its own."""

    def test_add_tree_routes_file_modes_through_packaged_mode(self):
        source = (RUNTIME / "lib/rtbuild.py").read_text(encoding="utf-8")
        self.assertIn("mode = packaged_mode(rel, st.st_mode, first_bytes)", source)
        self.assertNotIn("mode = 0o755 if st.st_mode & 0o111 else 0o644", source)


if __name__ == "__main__":
    unittest.main()
