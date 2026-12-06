"""Why a signature was refused: signed by a key not in the keyring
(`sig_unknown_key`, AdGuard may have changed its key) or anything else
(`sig_invalid`). Only the error code changes; what passes stays as it was.

Run with:  python3 -I -m unittest discover -s tests
"""

import os
import shutil
import tempfile
import unittest

from support import FIXTURES as ALL_FIXTURES, HAVE_REAL_CLI, NO_REAL_CLI, REAL_CLI_DIR, REAL_GPGV, flip_byte, main

FIXTURES = os.path.join(ALL_FIXTURES, "signature")

# What gpgv printed with the AdGuard keyring (see fixtures/signature/README.md).
UNKNOWN_KEY = """[GNUPG:] NEWSIG
[GNUPG:] ERRSIG 978CD17C29A05CF0 22 10 00 1796506094 9 4071ED8BEE32ACBB79B93971978CD17C29A05CF0
[GNUPG:] NO_PUBKEY 978CD17C29A05CF0
"""
BAD = """[GNUPG:] NEWSIG
[GNUPG:] KEY_CONSIDERED 28645AC9776EC4C00BCE2AFC0FE641E7235E2EC6 0
[GNUPG:] BADSIG 0FE641E7235E2EC6 AdGuard <devteam@adguard.com>
"""
NO_DATA = "[GNUPG:] NODATA 1\n[GNUPG:] NODATA 2\n"


class SignatureFailureTest(unittest.TestCase):
    def test_key_not_in_keyring(self):
        self.assertEqual(main.signature_failure(UNKNOWN_KEY), "sig_unknown_key")
        self.assertEqual(main.signature_failure("[GNUPG:] NO_PUBKEY 978CD17C29A05CF0\n"), "sig_unknown_key")
        only_errsig = UNKNOWN_KEY.replace("[GNUPG:] NO_PUBKEY 978CD17C29A05CF0\n", "")
        self.assertEqual(main.signature_failure(only_errsig), "sig_unknown_key")

    def test_everything_else_is_invalid(self):
        self.assertEqual(main.signature_failure(BAD), "sig_invalid")
        self.assertEqual(main.signature_failure(NO_DATA), "sig_invalid")
        self.assertEqual(main.signature_failure(""), "sig_invalid")
        # ERRSIG for another reason (4: unsupported algorithm) is not an unknown key.
        self.assertEqual(main.signature_failure(UNKNOWN_KEY.replace(" 9 ", " 4 ").replace(
            "[GNUPG:] NO_PUBKEY 978CD17C29A05CF0\n", "")), "sig_invalid")
        # A key in the keyring said no: not an unknown key, whatever else is there.
        self.assertEqual(main.signature_failure(UNKNOWN_KEY + BAD), "sig_invalid")
        # The words have to be gpgv's status lines.
        self.assertEqual(main.signature_failure("gpgv: NO_PUBKEY\n"), "sig_invalid")


@unittest.skipUnless(REAL_GPGV, "gpgv not found")
class RealGpgvTest(unittest.TestCase):
    """The real gpgv and the AdGuard key shipped in keys/adguard.gpg."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="adguard-vpn-sig-")
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def refused(self, binary, signature):
        with self.assertLogs(main.log, "ERROR"), self.assertRaises(main.PluginError) as caught:
            main.verify_signature(binary, signature)
        return caught.exception.code

    def test_other_key_is_unknown_key(self):
        binary = os.path.join(FIXTURES, "other-key.bin")
        self.assertEqual(self.refused(binary, binary + ".sig"), "sig_unknown_key")

    def test_broken_signature_is_invalid(self):
        signature = os.path.join(self.tmp, "broken.sig")
        with open(signature, "wb") as f:
            f.write(b"not a signature\n")
        self.assertEqual(self.refused(os.path.join(FIXTURES, "other-key.bin"), signature), "sig_invalid")

    @unittest.skipUnless(HAVE_REAL_CLI, NO_REAL_CLI)
    def test_real_cli_passes_and_changed_bytes_are_invalid(self):
        binary = os.path.join(self.tmp, "adguardvpn-cli")
        shutil.copyfile(os.path.join(REAL_CLI_DIR, "adguardvpn-cli"), binary)
        signature = os.path.join(REAL_CLI_DIR, "adguardvpn-cli.sig")
        main.verify_signature(binary, signature)
        flip_byte(binary)
        self.assertEqual(self.refused(binary, signature), "sig_invalid")


if __name__ == "__main__":
    unittest.main()
