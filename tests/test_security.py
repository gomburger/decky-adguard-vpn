"""The plugin runs as root. It must only run a CLI copy that passed AdGuard's
signature check in a root-only folder, and keep everything it writes, or reads
to decide what to do, in root-only folders.

Run with:  python3 -I -m unittest discover -s tests
Runs as a normal user: the expected owner (RUN_OWNER, TRUSTED_UIDS) becomes the
current user and RUN_DIR / DATA_ROOT move into a temporary folder.
"""

import asyncio
import hashlib
import io
import json
import os
import platform
import shutil
import stat
import tarfile
import tempfile
import unittest

from support import HAVE_REAL_CLI, NO_REAL_CLI, REAL_CLI_DIR, REAL_GPGV, REPO, flip_byte, main



def fake_signature(data):
    return hashlib.sha256(data).hexdigest().encode()


def fake_verify(binary, signature):
    """Stands in for gpgv: the "signature" is the binary's sha256."""
    with open(binary, "rb") as f, open(signature, "rb") as s:
        if s.read() != fake_signature(f.read()):
            raise main.PluginError("sig_invalid")


GOOD_CLI = b'#!/bin/sh\necho "good $0"\n'
EVIL_CLI = b'#!/bin/sh\necho "evil $0"\n'


class Isolated(unittest.TestCase):
    """Root-only folders in a temporary folder, owned by the current user."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="adguard-vpn-case-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        old_root = main.DATA_ROOT
        main.set_data_root(os.path.join(self.tmp, "root"))
        self.addCleanup(main.set_data_root, old_root)
        self.patch("RUN_DIR", os.path.join(self.tmp, "run"))
        self.patch("RUN_OWNER", os.getuid())
        self.patch("TRUSTED_UIDS", (0, os.getuid()))
        # The user-owned folders of older versions.
        self.patch("SETTINGS_DIR", os.path.join(self.tmp, "settings"))
        self.patch("RUNTIME_DIR", os.path.join(self.tmp, "runtime"))
        os.mkdir(main.SETTINGS_DIR)
        os.mkdir(main.RUNTIME_DIR)
        # The desktop user's home is the temporary folder; deleting "as the
        # owner" runs as the current user, since tests cannot switch users.
        self.patch("user_owner", lambda: (os.path.realpath(self.tmp), os.getuid(), os.getgid()))
        main.state.cli_verified = False
        main.state.cli_ident = None
        main.state.cli_failed = None
        main.state.error = ""
        main.state.cli_blocked = ""
        main.state.storage_ok = False
        main.state.prefs = main.clean_prefs(None)

    def patch(self, name, value):
        old = getattr(main, name)
        setattr(main, name, value)
        self.addCleanup(setattr, main, name, old)

    def write(self, path, data):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(data)


class CliBase(Isolated):
    def setUp(self):
        super().setUp()
        main.prepare_storage_blocking()
        self.store = os.path.join(self.tmp, "store")
        os.mkdir(self.store)
        self.patch("CLI_BIN", os.path.join(self.store, "adguardvpn-cli"))
        self.patch("CLI_SIG", main.CLI_BIN + ".sig")
        self.patch("verify_signature", fake_verify)
        self.store_cli(GOOD_CLI)

    def store_cli(self, data, signature=None):
        """Write the user-owned stored CLI, as an attacker or an install would."""
        for path in (main.CLI_BIN, main.CLI_SIG):
            if os.path.lexists(path):
                os.unlink(path)
        with open(main.CLI_BIN, "wb") as f:
            f.write(data)
        os.chmod(main.CLI_BIN, 0o755)
        with open(main.CLI_SIG, "wb") as f:
            f.write(fake_signature(data) if signature is None else signature)

    def run_copy(self):
        return main.run_paths()[0]

    def run_cli(self, *args):
        return asyncio.run(main.run_cli(*args))


class StagingTest(CliBase):
    def test_runs_only_the_copy(self):
        main.stage_cli_blocking(force=True)
        rc, out = self.run_cli("status")
        self.assertEqual(rc, 0)
        self.assertEqual(out, f"good {self.run_copy()}")
        st = os.lstat(self.run_copy())
        self.assertEqual(stat.S_IMODE(st.st_mode), 0o500)
        self.assertEqual(stat.S_IMODE(os.lstat(main.RUN_DIR).st_mode), 0o700)
        self.assertTrue(main.snapshot()["verified"])

    def test_swapping_stored_cli_does_not_change_copy(self):
        main.stage_cli_blocking(force=True)
        # Even with a signature that would pass, the swap must not reach the copy.
        self.store_cli(EVIL_CLI)
        rc, out = self.run_cli("status")
        self.assertEqual(out, f"good {self.run_copy()}")
        with open(self.run_copy(), "rb") as f:
            self.assertEqual(f.read(), GOOD_CLI)

    def test_swapping_whole_cli_folder_does_not_change_copy(self):
        main.stage_cli_blocking(force=True)
        shutil.rmtree(self.store)
        os.mkdir(self.store)
        self.store_cli(EVIL_CLI, signature=b"forged")
        rc, out = self.run_cli("status")
        self.assertEqual(out, f"good {self.run_copy()}")

    def test_bad_signature_makes_no_copy_and_refuses(self):
        self.store_cli(EVIL_CLI, signature=b"forged")
        with self.assertRaises(main.PluginError) as caught:
            main.stage_cli_blocking(force=True)
        self.assertEqual(caught.exception.code, "cli_unverified")
        self.assertFalse(os.path.lexists(self.run_copy()))
        self.assertEqual(os.listdir(main.RUN_DIR), [])
        rc, out = self.run_cli("status")
        self.assertEqual(rc, 126)
        self.assertNotIn("evil", out)
        self.assertEqual(main.state.error["code"], "cli_unverified")
        self.assertFalse(main.snapshot()["verified"])

    def test_bad_signature_on_reload_removes_old_copy(self):
        main.stage_cli_blocking(force=True)
        self.store_cli(EVIL_CLI, signature=b"forged")
        with self.assertRaises(main.PluginError):
            main.stage_cli_blocking(force=True)  # what plugin load does
        self.assertFalse(os.path.lexists(self.run_copy()))
        self.assertEqual(self.run_cli("status")[0], 126)

    def test_missing_signature_refuses(self):
        os.unlink(main.CLI_SIG)
        with self.assertRaises(main.PluginError) as caught:
            main.stage_cli_blocking(force=True)
        self.assertEqual(caught.exception.detail, "sig_missing")
        self.assertFalse(os.path.lexists(self.run_copy()))

    def test_stored_cli_as_fifo_refuses_without_hanging(self):
        os.unlink(main.CLI_BIN)
        os.mkfifo(main.CLI_BIN)
        with self.assertRaises(main.PluginError):
            main.stage_cli_blocking(force=True)

    def test_run_dir_with_wrong_mode_refuses(self):
        os.mkdir(main.RUN_DIR, 0o755)
        os.chmod(main.RUN_DIR, 0o755)
        with self.assertRaises(main.PluginError) as caught:
            main.stage_cli_blocking(force=True)
        self.assertEqual(caught.exception.code, "run_dir_bad")
        self.assertEqual(self.run_cli("status")[0], 126)
        self.assertEqual(os.listdir(main.RUN_DIR), [])

    def test_run_dir_with_wrong_owner_refuses(self):
        os.mkdir(main.RUN_DIR, 0o700)
        main.RUN_OWNER = os.getuid() + 1  # undone by the RUN_OWNER patch cleanup
        with self.assertRaises(main.PluginError) as caught:
            main.stage_cli_blocking(force=True)
        self.assertEqual(caught.exception.code, "run_dir_bad")
        self.assertEqual(self.run_cli("status")[0], 126)

    def test_run_dir_as_symlink_refuses(self):
        elsewhere = os.path.join(self.tmp, "elsewhere")
        os.mkdir(elsewhere, 0o700)
        os.symlink(elsewhere, main.RUN_DIR)
        with self.assertRaises(main.PluginError) as caught:
            main.stage_cli_blocking(force=True)
        self.assertEqual(caught.exception.code, "run_dir_bad")
        self.assertEqual(os.listdir(elsewhere), [])

    def test_copy_with_changed_mode_refuses(self):
        main.stage_cli_blocking(force=True)
        os.chmod(self.run_copy(), 0o755)
        self.assertEqual(self.run_cli("status")[0], 126)
        self.assertEqual(main.state.error["code"], "run_dir_bad")

    def test_missing_copy_is_made_again(self):
        main.stage_cli_blocking(force=True)
        os.unlink(self.run_copy())
        rc, out = self.run_cli("status")
        self.assertEqual(rc, 0)
        self.assertEqual(out, f"good {self.run_copy()}")
        self.assertTrue(os.path.isfile(self.run_copy()))

    def test_first_run_makes_copy_without_verified_marker(self):
        # Installs from before 0.8.x had no VERIFIED file; the .sig is enough.
        self.assertFalse(os.path.exists(os.path.join(self.store, "VERIFIED")))
        rc, out = self.run_cli("status")
        self.assertEqual(out, f"good {self.run_copy()}")
        self.assertTrue(main.snapshot()["verified"])

    def test_failed_files_are_not_checked_again_until_they_change(self):
        calls = []

        def counting_verify(binary, signature):
            calls.append(binary)
            fake_verify(binary, signature)

        self.patch("verify_signature", counting_verify)
        self.store_cli(EVIL_CLI, signature=b"forged")
        for _ in range(3):
            self.assertEqual(self.run_cli("status")[0], 126)
        self.assertEqual(len(calls), 1)
        self.store_cli(GOOD_CLI)  # e.g. reinstalled
        self.assertEqual(self.run_cli("status")[0], 0)

    def test_refused_cli_keeps_login_and_connection(self):
        main.state.license = {"logged_in": True, "email": "a@b.c", "tier": "FREE", "valid_until": ""}
        main.state.status = {"connected": True, "location": "Seoul", "mode": "TUN"}
        self.store_cli(EVIL_CLI, signature=b"forged")
        asyncio.run(main.refresh_status())
        asyncio.run(main.refresh_license(force=True))
        self.assertTrue(main.state.license["logged_in"])
        self.assertTrue(main.state.status["connected"])
        snap = main.snapshot()
        self.assertTrue(snap["blocked"])
        self.assertFalse(snap["verified"])
        # Once good files are back, the next run makes the copy and unblocks.
        self.store_cli(GOOD_CLI)
        self.assertEqual(self.run_cli("status")[0], 0)
        self.assertFalse(main.snapshot()["blocked"])

    def test_path_has_no_user_folder(self):
        path = main.cli_env()["PATH"].split(":")
        self.assertNotIn(main.CLI_DIR, path)
        for folder in path:
            self.assertFalse(folder.startswith(os.path.expanduser("~")), folder)


@unittest.skipUnless(REAL_GPGV, "gpgv not found")
@unittest.skipUnless(HAVE_REAL_CLI, NO_REAL_CLI)
class RealSignatureTest(Isolated):
    """The real gpgv and the AdGuard key shipped in keys/adguard.gpg."""

    def setUp(self):
        super().setUp()
        main.prepare_storage_blocking()
        store = os.path.join(self.tmp, "store")
        shutil.copytree(REAL_CLI_DIR, store)
        self.patch("CLI_BIN", os.path.join(store, "adguardvpn-cli"))
        self.patch("CLI_SIG", os.path.join(store, "adguardvpn-cli.sig"))

    def test_real_signature_passes(self):
        main.stage_cli_blocking(force=True)
        self.assertTrue(main.state.cli_verified)
        self.assertTrue(os.path.isfile(main.run_paths()[0]))

    def test_one_changed_byte_fails(self):
        flip_byte(main.CLI_BIN)
        with self.assertRaises(main.PluginError) as caught:
            main.stage_cli_blocking(force=True)
        self.assertEqual(caught.exception.detail, "sig_invalid")
        self.assertFalse(os.path.lexists(main.run_paths()[0]))

    def test_other_key_is_refused_as_unknown_key(self):
        other = os.path.join(REPO, "tests", "fixtures", "signature", "other-key.bin")
        shutil.copyfile(other, main.CLI_BIN)
        shutil.copyfile(other + ".sig", main.CLI_SIG)
        with self.assertRaises(main.PluginError) as caught:
            main.stage_cli_blocking(force=True)
        self.assertEqual((caught.exception.code, caught.exception.detail), ("cli_unverified", "sig_unknown_key"))
        self.assertFalse(os.path.lexists(main.run_paths()[0]))


class StorageTest(Isolated):
    def test_data_root_is_made_root_only(self):
        main.prepare_storage_blocking()
        self.assertTrue(main.state.storage_ok)
        self.assertEqual(stat.S_IMODE(os.lstat(main.DATA_ROOT).st_mode), 0o700)

    def test_data_root_with_wrong_mode_refuses(self):
        os.mkdir(main.DATA_ROOT, 0o755)
        os.chmod(main.DATA_ROOT, 0o755)
        with self.assertRaises(main.PluginError) as caught:
            main.prepare_storage_blocking()
        self.assertEqual(caught.exception.code, "run_dir_bad")
        self.assertFalse(main.state.storage_ok)

    def test_data_root_with_wrong_owner_refuses(self):
        os.mkdir(main.DATA_ROOT, 0o700)
        main.RUN_OWNER = os.getuid() + 1  # undone by the patch cleanup
        with self.assertRaises(main.PluginError):
            main.prepare_storage_blocking()

    def test_data_root_as_symlink_refuses(self):
        elsewhere = os.path.join(self.tmp, "elsewhere")
        os.mkdir(elsewhere, 0o700)
        os.symlink(elsewhere, main.DATA_ROOT)
        with self.assertRaises(main.PluginError):
            main.prepare_storage_blocking()

    def test_writable_parent_refuses(self):
        os.chmod(self.tmp, 0o777)
        with self.assertRaises(main.PluginError):
            main.prepare_storage_blocking()

    def test_parent_owned_by_someone_else_refuses(self):
        main.TRUSTED_UIDS = (0,)  # the temporary folder belongs to the current user
        with self.assertRaises(main.PluginError):
            main.prepare_storage_blocking()

    def test_cli_refused_without_storage(self):
        self.assertFalse(main.state.storage_ok)
        with self.assertRaises(main.PluginError) as caught:
            asyncio.run(main.checked_cli())
        self.assertEqual(caught.exception.code, "run_dir_bad")


class PluginFilesTest(Isolated):
    def old(self, name):
        return os.path.join(main.SETTINGS_DIR, name)

    def test_prefs_are_moved_and_old_files_removed(self):
        prefs = {"auto_connect": True, "top_bar_icon": False, "location": "SEOUL", "favorites": ["SEOUL", "TOKYO"]}
        self.write(self.old("prefs.json"), json.dumps(prefs).encode())
        self.write(self.old("cache.json"), b'{"status": {}}')
        main.prepare_storage_blocking()
        self.assertEqual(main.load_prefs(), prefs)
        for name in ("prefs.json", "cache.json"):
            self.assertFalse(os.path.lexists(self.old(name)))
        self.assertFalse(os.path.lexists(main.CACHE_FILE))  # not moved; rebuilt later

    def test_prefs_values_are_checked(self):
        raw = {"auto_connect": "yes", "top_bar_icon": 0, "location": "x" * 500, "favorites": ["A", 3, "A", "B\n"],
               "extra": 1}
        self.write(self.old("prefs.json"), json.dumps(raw).encode())
        main.prepare_storage_blocking()
        self.assertEqual(main.load_prefs(), {"auto_connect": False, "top_bar_icon": True, "location": "", "favorites": ["A"]})

    def test_top_bar_icon_is_on_until_turned_off(self):
        main.prepare_storage_blocking()
        # Saved before 0.9.1, without the setting.
        main.state.prefs = {"auto_connect": True, "location": "SEOUL", "favorites": []}
        main.save_prefs()
        main.state.prefs = main.load_prefs()
        self.assertTrue(main.state.prefs["top_bar_icon"])
        snap = asyncio.run(main.Plugin().set_top_bar_icon(False))
        self.assertFalse(snap["prefs"]["top_bar_icon"])
        self.assertEqual(main.load_prefs(), {"auto_connect": True, "top_bar_icon": False, "location": "SEOUL", "favorites": []})

    def test_broken_json_starts_from_defaults(self):
        self.write(self.old("prefs.json"), b"{not json")
        main.prepare_storage_blocking()
        self.assertEqual(main.load_prefs(), main.clean_prefs(None))
        self.assertFalse(os.path.lexists(self.old("prefs.json")))

    def test_symlinked_old_prefs_is_not_read_and_target_kept(self):
        target = os.path.join(self.tmp, "secret.json")
        self.write(target, json.dumps({"auto_connect": True}).encode())
        os.symlink(target, self.old("prefs.json"))
        main.prepare_storage_blocking()
        self.assertEqual(main.load_prefs(), main.clean_prefs(None))
        self.assertFalse(os.path.lexists(self.old("prefs.json")))
        self.assertTrue(os.path.isfile(target))

    def test_fifo_old_prefs_is_not_read(self):
        os.mkfifo(self.old("prefs.json"))
        main.prepare_storage_blocking()  # must not hang
        self.assertEqual(main.load_prefs(), main.clean_prefs(None))

    def test_oversized_old_prefs_is_not_read(self):
        self.write(self.old("prefs.json"), b" " * (main.PREFS_MAX_BYTES + 1))
        main.prepare_storage_blocking()
        self.assertEqual(main.load_prefs(), main.clean_prefs(None))

    def test_existing_new_prefs_are_not_overwritten(self):
        main.prepare_storage_blocking()
        main.state.prefs = {"auto_connect": True, "location": "", "favorites": []}
        main.save_prefs()
        self.write(self.old("prefs.json"), json.dumps({"auto_connect": False}).encode())
        main.prepare_storage_blocking()
        self.assertTrue(main.load_prefs()["auto_connect"])

    def test_saving_through_planted_tmp_link_keeps_target(self):
        main.prepare_storage_blocking()
        victim = os.path.join(self.tmp, "victim")
        self.write(victim, b"keep")
        os.symlink(victim, main.PREFS_FILE + ".tmp")
        os.symlink(victim, main.CACHE_FILE + ".tmp")
        main.state.prefs = {"auto_connect": True, "location": "SEOUL", "favorites": []}
        main.save_prefs()
        main.save_cache()
        with open(victim, "rb") as f:
            self.assertEqual(f.read(), b"keep")
        self.assertEqual(main.load_prefs()["location"], "SEOUL")
        self.assertFalse(os.path.islink(main.PREFS_FILE))
        self.assertEqual(stat.S_IMODE(os.lstat(main.PREFS_FILE).st_mode), 0o600)

    def test_cache_values_are_checked(self):
        main.prepare_storage_blocking()
        self.write(main.CACHE_FILE, json.dumps({"status": {"connected": "yes"},
                                                "license": {"logged_in": True, "email": 5}}).encode())
        self.assertEqual(main.load_cache(), {})


# A stand-in CLI that reports risky settings and records every call (with the
# HOME and data folder it was given) in its data folder.
RISKY_CLI = b"""#!/bin/sh
echo "HOME=$HOME DATA=$AGVPN_CLI_DATA_PATH ARGS=$*" >> "$AGVPN_CLI_DATA_PATH/calls"
case "$1 $2" in
"config show")
  printf 'Current configuration:\n\tData directory: x\n\tMode: socks\n\tSOCKS host: 0.0.0.0\n'
  printf '\tSOCKS username: u\n\tDNS upstream: 1.1.1.1\n\tTunnel routing mode: script\n'
  printf '\tChange system DNS: off\n\tOutbound interface override: eth9\n'
  printf '\tTUN interface name: tun9\n\tUse existing TUN interface: on\n' ;;
"site-exclusions mode") if [ -z "$3" ]; then echo "Current exclusion mode is SELECTIVE"; fi ;;
"site-exclusions show") printf 'Exclusions for GENERAL mode:\nexample.com\n' ;;
esac
"""

DEFAULT_CLI = b"""#!/bin/sh
echo "ARGS=$*" >> "$AGVPN_CLI_DATA_PATH/calls"
case "$1 $2" in
"config show")
  printf 'Current configuration:\n\tMode: tun\n\tSOCKS host: 127.0.0.1\n\tSOCKS username: \n'
  printf '\tDNS upstream: Default (provided by AdGuard VPN)\n\tTunnel routing mode: not set\n'
  printf '\tOutbound interface override: not set\n\tTUN interface name: not set\n'
  printf '\tUse existing TUN interface: Default (off)\n\tChange system DNS: on\n' ;;
"site-exclusions mode") echo "Current exclusion mode is GENERAL" ;;
"site-exclusions show") printf 'Exclusions for GENERAL mode:\n\n' ;;
esac
"""


class CliDataTest(CliBase):
    def old_data(self, name=""):
        return os.path.join(main.SETTINGS_DIR, "home", ".local", "share", "adguardvpn-cli", name)

    def calls(self):
        path = os.path.join(main.CLI_DATA, "calls")
        if not os.path.exists(path):
            return []
        with open(path) as f:
            return [line.split("ARGS=", 1)[1].strip() for line in f]

    def test_cli_gets_root_only_home_and_data(self):
        self.store_cli(RISKY_CLI)
        self.run_cli("status")
        with open(os.path.join(main.CLI_DATA, "calls")) as f:
            line = f.read()
        self.assertIn(f"HOME={main.CLI_HOME} ", line)
        self.assertIn(f"DATA={main.CLI_DATA} ", line)
        for path in (main.CLI_DATA, main.CLI_HOME):
            self.assertEqual(stat.S_IMODE(os.lstat(path).st_mode), 0o700)

    def test_login_and_cache_move_but_not_logs_or_scripts(self):
        moved = {"adguardvpn-cli.conf": b"conf", "cache_selector.dat": b"c1",
                 "cache_selector_config.dat": b"c2"}
        left = {"app.log": b"log", "tunnel.log": b"log", "resolv.conf": b"ns",
                "setup_routes.sh": b"#!/bin/sh\n"}
        for name, data in {**moved, **left}.items():
            self.write(self.old_data(name), data)
        main.prepare_storage_blocking()
        for name, data in moved.items():
            with open(os.path.join(main.CLI_DATA, name), "rb") as f:
                self.assertEqual(f.read(), data)
            self.assertEqual(stat.S_IMODE(os.lstat(os.path.join(main.CLI_DATA, name)).st_mode), 0o600)
        for name in left:
            self.assertFalse(os.path.lexists(os.path.join(main.CLI_DATA, name)), name)
        self.assertFalse(os.path.lexists(os.path.join(main.SETTINGS_DIR, "home")))

    def test_symlinked_old_conf_is_not_moved_and_target_kept(self):
        target = os.path.join(self.tmp, "secret")
        self.write(target, b"secret")
        os.makedirs(self.old_data())
        os.symlink(target, self.old_data("adguardvpn-cli.conf"))
        main.prepare_storage_blocking()
        self.assertFalse(os.path.lexists(os.path.join(main.CLI_DATA, "adguardvpn-cli.conf")))
        with open(target, "rb") as f:
            self.assertEqual(f.read(), b"secret")

    def test_symlinked_old_folder_is_not_followed(self):
        elsewhere = os.path.join(self.tmp, "elsewhere")
        self.write(os.path.join(elsewhere, "adguardvpn-cli.conf"), b"conf")
        os.makedirs(os.path.join(main.SETTINGS_DIR, "home", ".local"))
        os.symlink(elsewhere, os.path.join(main.SETTINGS_DIR, "home", ".local", "share"))
        main.prepare_storage_blocking()
        self.assertFalse(os.path.lexists(os.path.join(main.CLI_DATA, "adguardvpn-cli.conf")))
        self.assertTrue(os.path.isfile(os.path.join(elsewhere, "adguardvpn-cli.conf")))
        self.assertFalse(os.path.lexists(os.path.join(main.SETTINGS_DIR, "home")))

    def test_fifo_and_oversized_old_files_are_not_moved(self):
        os.makedirs(self.old_data())
        os.mkfifo(self.old_data("adguardvpn-cli.conf"))
        self.write(self.old_data("cache_selector.dat"), b"x" * (main.CLI_DATA_MAX_BYTES + 1))
        self.write(self.old_data("cache_selector_config.dat"), b"ok")
        main.prepare_storage_blocking()  # must not hang
        self.assertFalse(os.path.lexists(os.path.join(main.CLI_DATA, "adguardvpn-cli.conf")))
        self.assertFalse(os.path.lexists(os.path.join(main.CLI_DATA, "cache_selector.dat")))
        self.assertTrue(os.path.isfile(os.path.join(main.CLI_DATA, "cache_selector_config.dat")))

    def test_existing_login_is_not_overwritten(self):
        self.write(os.path.join(main.CLI_DATA, "adguardvpn-cli.conf"), b"new")
        self.write(self.old_data("adguardvpn-cli.conf"), b"old")
        main.prepare_storage_blocking()
        with open(os.path.join(main.CLI_DATA, "adguardvpn-cli.conf"), "rb") as f:
            self.assertEqual(f.read(), b"new")
        self.assertFalse(os.path.lexists(os.path.join(main.SETTINGS_DIR, "home")))

    def test_risky_settings_are_restored(self):
        self.store_cli(RISKY_CLI)
        with self.assertLogs("adguard-vpn", "WARNING") as logs:
            restored = asyncio.run(main.enforce_cli_settings())
        calls = self.calls()
        for command in (
            "config set-mode tun", "config set-socks-host 127.0.0.1", "config clear-socks-auth",
            "config set-dns default", "config set-tun-routing-mode auto",
            "config set-bound-if-override", "config set-tun-device-name-use-existing off",
            "config set-tun-device-name", "config set-change-system-dns on",
            "site-exclusions mode general", "site-exclusions clear",
        ):
            self.assertIn(command, calls)
        self.assertLess(calls.index("config set-tun-device-name-use-existing off"),
                        calls.index("config set-tun-device-name"))
        self.assertEqual(len(restored), 11, restored)
        text = "\n".join(logs.output)
        for value in ("0.0.0.0", "1.1.1.1", "eth9", "tun9", "example.com"):
            self.assertNotIn(value, text)

    def test_default_settings_are_left_alone(self):
        self.store_cli(DEFAULT_CLI)
        restored = asyncio.run(main.enforce_cli_settings())
        self.assertEqual(restored, [])
        # `--version` is read once when the checked copy is made.
        self.assertEqual([c for c in self.calls() if c != "--version"],
                         ["config show", "site-exclusions mode", "site-exclusions show"])

    def test_system_dns_not_set_is_turned_on(self):
        # A CLI that has not connected yet shows "not set".
        self.store_cli(DEFAULT_CLI.replace(b"Change system DNS: on", b"Change system DNS: not set"))
        with self.assertLogs("adguard-vpn", "WARNING"):
            restored = asyncio.run(main.enforce_cli_settings())
        self.assertEqual(restored, ["Change system DNS"])
        self.assertIn("config set-change-system-dns on", self.calls())

    def test_cli_output_with_values_is_not_logged(self):
        self.store_cli(RISKY_CLI)
        with self.assertLogs("adguard-vpn", "DEBUG") as logs:
            asyncio.run(main.enforce_cli_settings())
        self.assertNotIn("0.0.0.0", "\n".join(logs.output))


VERSION_CLI = b"""#!/bin/sh
[ "$1" = "--version" ] && echo "AdGuard VPN CLI v1.8.3"
exit 0
"""


class VersionTest(CliBase):
    def test_version_comes_from_checked_copy(self):
        self.store_cli(VERSION_CLI)
        main.stage_cli_blocking(force=True)
        asyncio.run(main.refresh_version())
        self.assertEqual(main.state.version, "v1.8.3")

    def test_files_in_stores_do_not_change_version(self):
        self.store_cli(VERSION_CLI)
        main.stage_cli_blocking(force=True)
        for folder in (self.store, main.CLI_DIR, os.path.join(main.RUNTIME_DIR, "cli")):
            self.write(os.path.join(folder, "VERSION"), b"v9.9.9")
        main.state.version = ""
        asyncio.run(main.refresh_version())
        self.assertEqual(main.state.version, "v1.8.3")

    def test_no_version_without_a_checked_copy(self):
        self.store_cli(VERSION_CLI, signature=b"forged")
        asyncio.run(main.refresh_version())
        self.assertEqual(main.state.version, "")


class UninstallTest(CliBase):
    def test_uninstall_removes_cli_and_login_but_keeps_prefs(self):
        os.mkdir(main.CLI_DIR, 0o700)
        self.patch("CLI_BIN", os.path.join(main.CLI_DIR, "adguardvpn-cli"))
        self.patch("CLI_SIG", main.CLI_BIN + ".sig")
        self.store_cli(DEFAULT_CLI)
        main.state.prefs = {"auto_connect": True, "location": "SEOUL", "favorites": ["SEOUL"]}
        main.save_prefs()
        self.write(os.path.join(main.CLI_DATA, "adguardvpn-cli.conf"), b"login")
        self.write(os.path.join(main.TMP_DIR, "tmpx", "archive"), b"x")
        # Leftovers in the old user-owned folders, one of them a planted link.
        victim = os.path.join(self.tmp, "victim")
        self.write(victim, b"keep")
        self.write(os.path.join(main.RUNTIME_DIR, "cli", "adguardvpn-cli"), b"old")
        os.makedirs(os.path.join(main.SETTINGS_DIR, "home"))
        os.symlink(victim, os.path.join(main.SETTINGS_DIR, "cache.json"))
        snap = asyncio.run(main.Plugin().uninstall_cli())
        self.assertFalse(snap["installed"])
        self.assertEqual(snap["error"], "")
        self.assertFalse(os.path.lexists(main.CLI_DIR))
        self.assertFalse(os.path.lexists(main.run_paths()[0]))
        self.assertEqual(os.listdir(main.CLI_DATA), [])
        self.assertEqual(os.listdir(main.TMP_DIR), [])
        self.assertEqual(os.listdir(main.RUNTIME_DIR), [])
        self.assertEqual(os.listdir(main.SETTINGS_DIR), [])
        with open(victim, "rb") as f:
            self.assertEqual(f.read(), b"keep")
        self.assertEqual(main.load_prefs()["favorites"], ["SEOUL"])


class CliStoreTest(Isolated):
    def setUp(self):
        super().setUp()
        self.patch("verify_signature", fake_verify)
        self.old_dir = os.path.join(main.RUNTIME_DIR, "cli")

    def old_store(self, data, signature=None):
        self.write(os.path.join(self.old_dir, "adguardvpn-cli"), data)
        self.write(os.path.join(self.old_dir, "adguardvpn-cli.sig"),
                   fake_signature(data) if signature is None else signature)
        self.write(os.path.join(self.old_dir, "VERSION"), b"v9.9.9")
        self.write(os.path.join(self.old_dir, "bash-completion.sh"), b"x")

    def test_old_store_moves_with_only_binary_and_signature(self):
        self.old_store(GOOD_CLI)
        main.prepare_storage_blocking()
        self.assertEqual(sorted(os.listdir(main.CLI_DIR)), ["adguardvpn-cli", "adguardvpn-cli.sig"])
        with open(main.CLI_BIN, "rb") as f:
            self.assertEqual(f.read(), GOOD_CLI)
        self.assertEqual(stat.S_IMODE(os.lstat(main.CLI_DIR).st_mode), 0o700)
        self.assertFalse(os.path.lexists(self.old_dir))

    def test_old_store_with_bad_signature_is_not_moved(self):
        self.old_store(EVIL_CLI, signature=b"forged")
        main.prepare_storage_blocking()
        self.assertFalse(os.path.lexists(main.CLI_BIN))
        self.assertFalse(os.path.lexists(main.CLI_DIR + ".new"))
        self.assertFalse(os.path.lexists(self.old_dir))
        self.assertFalse(main.snapshot()["installed"])

    def test_symlinked_old_store_is_not_followed(self):
        elsewhere = os.path.join(self.tmp, "elsewhere")
        self.write(os.path.join(elsewhere, "adguardvpn-cli"), GOOD_CLI)
        self.write(os.path.join(elsewhere, "adguardvpn-cli.sig"), fake_signature(GOOD_CLI))
        os.symlink(elsewhere, self.old_dir)
        main.prepare_storage_blocking()
        self.assertFalse(os.path.lexists(main.CLI_BIN))
        self.assertTrue(os.path.isfile(os.path.join(elsewhere, "adguardvpn-cli")))

    def test_install_works_only_in_root_only_folders(self):
        main.prepare_storage_blocking()
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode="w:gz") as tar:
            for name, data in (("adguardvpn-cli", GOOD_CLI), ("adguardvpn-cli.sig", fake_signature(GOOD_CLI)),
                               ("bash-completion.sh", b"x")):
                info = tarfile.TarInfo(f"adguardvpn-cli-v1.8.3/{name}")
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
        temp_dirs = []

        def fake_fetch(url, dest=None):
            temp_dirs.append(os.path.dirname(dest))
            with open(dest, "wb") as f:
                f.write(archive.getvalue())

        machine = platform.machine().lower()
        self.patch("latest_release", lambda: {"tag_name": "v1.8.3", "assets": [
            {"name": f"adguardvpn_cli-linux-{machine}.tar.gz", "browser_download_url": "x"}]})
        self.patch("fetch", fake_fetch)
        self.patch("stage_cli_blocking", lambda force=False: None)
        main.install_cli_blocking()
        self.assertTrue(temp_dirs[0].startswith(main.TMP_DIR + os.sep))
        self.assertEqual(os.listdir(main.TMP_DIR), [])
        with open(main.CLI_BIN, "rb") as f:
            self.assertEqual(f.read(), GOOD_CLI)
        self.assertNotIn("bash-completion.sh", os.listdir(main.CLI_DIR))
        self.assertEqual(os.listdir(main.RUNTIME_DIR), [])


class OwnedRemovalTest(Isolated):
    """Leftovers in the user's folders are deleted as their owner, and never
    through a link anywhere along the path."""

    def victim(self, *parts):
        path = os.path.join(self.tmp, "victim", *parts)
        self.write(os.path.join(path, "marker"), b"keep")
        return path

    def assert_kept(self, path):
        with open(os.path.join(path, "marker"), "rb") as f:
            self.assertEqual(f.read(), b"keep")

    def relink(self, name, target):
        """Replace one of the old Decky folders with a link, as the user could."""
        path = getattr(main, name)
        shutil.rmtree(path)
        os.symlink(target, path)

    def test_settings_dir_as_link_does_not_delete_its_target(self):
        home = self.victim("home")
        self.relink("SETTINGS_DIR", os.path.dirname(home))
        main.prepare_storage_blocking()
        asyncio.run(main.Plugin().uninstall_cli())
        self.assert_kept(home)

    def test_runtime_dir_as_link_does_not_delete_its_target(self):
        cli = self.victim("cli")
        self.relink("RUNTIME_DIR", os.path.dirname(cli))
        main.prepare_storage_blocking()
        asyncio.run(main.Plugin().uninstall_cli())
        self.assert_kept(cli)

    def test_link_in_the_middle_of_the_path_is_not_followed(self):
        # tmp/homebrew/settings -> tmp/victim; SETTINGS_DIR = tmp/homebrew/settings/plugin
        home = self.victim("plugin", "home")
        os.makedirs(os.path.join(self.tmp, "homebrew"))
        os.symlink(os.path.join(self.tmp, "victim"), os.path.join(self.tmp, "homebrew", "settings"))
        self.patch("SETTINGS_DIR", os.path.join(self.tmp, "homebrew", "settings", "plugin"))
        self.patch("RUNTIME_DIR", os.path.join(self.tmp, "homebrew", "settings", "plugin"))
        main.prepare_storage_blocking()
        asyncio.run(main.Plugin().uninstall_cli())
        self.assert_kept(home)

    def test_old_data_is_not_read_through_a_link_in_the_path(self):
        target = os.path.join(self.tmp, "elsewhere")
        self.write(os.path.join(target, "prefs.json"), json.dumps({"auto_connect": True}).encode())
        self.relink("SETTINGS_DIR", target)
        main.prepare_storage_blocking()
        self.assertFalse(main.load_prefs()["auto_connect"])
        self.assertTrue(os.path.isfile(os.path.join(target, "prefs.json")))

    def test_plain_old_folders_are_removed_as_their_owner(self):
        calls = []
        real = main.run_as_user

        def recording(args, uid, gid, timeout):
            calls.append((args, uid, gid))
            return real(args, uid, gid, timeout)

        self.patch("run_as_user", recording)
        self.write(os.path.join(main.SETTINGS_DIR, "home", ".local", "share", "adguardvpn-cli", "app.log"), b"x")
        self.write(os.path.join(main.RUNTIME_DIR, "cli", "VERSION"), b"x")
        self.write(os.path.join(main.SETTINGS_DIR, "cache.json"), b"{}")
        main.prepare_storage_blocking()
        self.assertEqual(os.listdir(main.SETTINGS_DIR), [])
        self.assertEqual(os.listdir(main.RUNTIME_DIR), [])
        self.assertTrue(calls)
        for args, uid, gid in calls:
            self.assertEqual(args[:3], ["/usr/bin/rm", "-rf", "--"])
            self.assertEqual((uid, gid), (os.getuid(), os.getgid()))

    def test_rejected_user_switch_skips_removal_without_raising(self):
        for error in (TypeError("unexpected keyword argument 'user'"), ValueError("bad group")):
            def rejecting(args, uid, gid, timeout):
                raise error

            self.patch("run_as_user", rejecting)
            path = os.path.join(main.SETTINGS_DIR, "cache.json")
            self.write(path, b"{}")
            self.assertFalse(main.remove_owned_path(path))
            self.assertTrue(os.path.exists(path))

    def test_rejected_user_switch_still_moves_data_and_keeps_storage(self):
        def rejecting(args, uid, gid, timeout):
            raise TypeError("unexpected keyword argument 'user'")

        self.patch("run_as_user", rejecting)
        prefs = {"auto_connect": True, "top_bar_icon": False, "location": "SEOUL", "favorites": ["SEOUL"]}
        self.write(os.path.join(main.SETTINGS_DIR, "prefs.json"), json.dumps(prefs).encode())
        self.write(os.path.join(main.SETTINGS_DIR, "home", ".local", "share", "adguardvpn-cli",
                                "adguardvpn-cli.conf"), b"login")
        main.prepare_storage_blocking()
        self.assertTrue(main.state.storage_ok)
        self.assertEqual(main.load_prefs(), prefs)
        with open(os.path.join(main.CLI_DATA, "adguardvpn-cli.conf"), "rb") as f:
            self.assertEqual(f.read(), b"login")
        # Only the removal of the old places was skipped.
        self.assertTrue(os.path.exists(os.path.join(main.SETTINGS_DIR, "prefs.json")))
        self.assertTrue(os.path.isdir(os.path.join(main.SETTINGS_DIR, "home")))

    def test_unknown_or_root_user_deletes_nothing_and_carries_on(self):
        # user_owner() is None for a missing, mismatched or root-owned home.
        self.patch("user_owner", lambda: None)
        home = os.path.join(main.SETTINGS_DIR, "home")
        self.write(os.path.join(home, "marker"), b"keep")
        self.write(os.path.join(main.SETTINGS_DIR, "prefs.json"), json.dumps({"auto_connect": True}).encode())
        main.prepare_storage_blocking()
        self.assertTrue(main.state.storage_ok)
        self.assert_kept(home)
        self.assertFalse(main.load_prefs()["auto_connect"])  # not read either

    def test_user_owner_refuses_root_and_mismatches(self):
        real_user_owner = OwnedRemovalTest.real_user_owner
        old = os.environ.get("DECKY_USER_HOME")
        self.addCleanup(lambda: os.environ.__setitem__("DECKY_USER_HOME", old) if old is not None
                        else os.environ.pop("DECKY_USER_HOME", None))
        os.environ.pop("DECKY_USER_HOME", None)
        self.assertIsNone(real_user_owner())
        os.environ["DECKY_USER_HOME"] = "/"  # owned by root
        self.assertIsNone(real_user_owner())
        os.environ["DECKY_USER_HOME"] = self.tmp  # not this user's passwd home
        self.assertIsNone(real_user_owner())
        link = os.path.join(self.tmp, "homelink")
        os.symlink(os.path.expanduser("~"), link)
        os.environ["DECKY_USER_HOME"] = link  # a link, not the folder
        self.assertIsNone(real_user_owner())
        os.environ["DECKY_USER_HOME"] = os.path.expanduser("~")
        if os.getuid() != 0:
            self.assertEqual(real_user_owner()[1], os.getuid())


OwnedRemovalTest.real_user_owner = staticmethod(main.user_owner)


FAILING_CLI = b"""#!/bin/sh
case "$1" in
--version) echo "AdGuard VPN CLI v1.8.3" ;;
config) [ "$2" = "show" ] && exit 1 ;;
esac
exit 0
"""


class AutoConnectTest(CliBase):
    def start(self, cli):
        self.store_cli(cli)
        main.state.prefs = {"auto_connect": True, "location": "", "favorites": []}
        main.save_prefs()
        started = []

        async def fake_auto_connect():
            started.append(True)

        self.patch("auto_connect_task", fake_auto_connect)
        self.patch("request_update_check", lambda: None)
        self.patch("request_refresh", lambda: None)
        main.state.version = ""

        async def run():
            await main.Plugin()._main()
            await asyncio.sleep(0)

        asyncio.run(run())
        return started

    def test_failed_settings_check_skips_auto_connect(self):
        with self.assertLogs("adguard-vpn", "WARNING") as logs:
            started = self.start(FAILING_CLI)
        self.assertEqual(started, [])
        self.assertIn("auto-connect skipped", "\n".join(logs.output))

    def test_checked_settings_allow_auto_connect(self):
        started = self.start(DEFAULT_CLI.replace(b'case "$1 $2" in', b'case "$1 $2" in\n"--version ") echo v1.8.3 ;;'))
        self.assertEqual(started, [True])


if __name__ == "__main__":
    unittest.main()
