"""What every Python test starts from: main.py imported with Decky's per-plugin
folders in a temporary folder (removed when the tests end), and the real gpgv and
CLI for the tests that check AdGuard's signature.

    from support import main
"""

import atexit
import os
import shutil
import sys
import tempfile

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIXTURES = os.path.join(REPO, "tests", "fixtures")

_settings = tempfile.mkdtemp(prefix="adguard-vpn-test-")
atexit.register(shutil.rmtree, _settings, True)
os.environ["DECKY_PLUGIN_SETTINGS_DIR"] = os.path.join(_settings, "settings")
os.environ["DECKY_PLUGIN_RUNTIME_DIR"] = os.path.join(_settings, "data")
sys.path.insert(0, REPO)
import main  # noqa: E402

# A real CLI and its .sig, for the tests with the real gpgv and AdGuard key. Since
# 0.8.4 the installed one is root-only, so keep a copy outside the repository.
REAL_CLI_DIR = os.environ.get(
    "ADGUARD_TEST_CLI_DIR", os.path.expanduser("~/Projects/decky-adguard-vpn-tools/real-cli")
)
REAL_GPGV = next((p for p in main.GPGV_PATHS if os.path.isfile(p)), None) or shutil.which("gpgv")
HAVE_REAL_CLI = (os.path.isfile(os.path.join(REAL_CLI_DIR, "adguardvpn-cli"))
                 and os.path.isfile(os.path.join(REAL_CLI_DIR, "adguardvpn-cli.sig")))
NO_REAL_CLI = "no installed adguardvpn-cli with .sig (set ADGUARD_TEST_CLI_DIR)"


def flip_byte(path, at=4096):
    """Change one byte of a file in place."""
    with open(path, "r+b") as f:
        f.seek(at)
        byte = f.read(1)
        f.seek(at)
        f.write(bytes([byte[0] ^ 0xFF]))
