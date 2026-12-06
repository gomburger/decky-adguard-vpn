"""Reading the AdGuard VPN CLI's output, which has no machine-readable form: the
state from `status`, the account from `license` and the table from
`list-locations`, against what CLI v1.8.3 really prints (fixtures/cli-1.8.3, see
its README). Output in no known form must keep the last state, not turn into
"disconnected" or "logged out", and is logged once.

Run with:  python3 -I -m unittest discover -s tests
"""

import asyncio
import os
import unittest
from unittest import mock

from support import FIXTURES as ALL_FIXTURES, main

FIXTURES = os.path.join(ALL_FIXTURES, "cli-1.8.3")


def fixture(name):
    """The output as run_cli hands it on: with colour codes and carriage returns removed."""
    with open(os.path.join(FIXTURES, name), encoding="utf-8") as f:
        return main.clean(f.read())


class StatusTest(unittest.TestCase):
    def test_connected(self):
        self.assertEqual(main.parse_status(0, fixture("status-connected.txt")),
                         {"connected": True, "location": "SEOUL", "mode": "TUN"})

    def test_disconnected(self):
        self.assertEqual(main.parse_status(0, fixture("status-disconnected.txt")),
                         {"connected": False, "location": "", "mode": ""})

    def test_logged_out(self):
        self.assertEqual(main.parse_status(main.NOT_LOGGED_IN_RC, fixture("status-logged-out.txt")),
                         {"connected": False, "location": "", "mode": ""})

    def test_unknown_output_is_not_disconnected(self):
        self.assertIsNone(main.parse_status(0, "Tunnel: up (Seoul)"))
        self.assertIsNone(main.parse_status(0, ""))

    def test_failed_command_is_not_disconnected(self):
        # Before 0.9.0 any failed run showed disconnected; now it could raise a false drop notice.
        self.assertIsNone(main.parse_status(1, "something went wrong"))
        self.assertIsNone(main.parse_status(124, "timed out after 15s: status"))
        # Said by the CLI, it is disconnected whatever the exit code.
        self.assertFalse(main.parse_status(1, "VPN is disconnected")["connected"])


class LicenseTest(unittest.TestCase):
    def test_premium(self):
        self.assertEqual(main.parse_license(0, fixture("license-premium.txt")), {
            "logged_in": True, "email": "user@example.com", "tier": "PREMIUM", "valid_until": "2030-01-01",
        })

    def test_free(self):
        self.assertEqual(main.parse_license(0, fixture("license-free.txt")), {
            "logged_in": True, "email": "user@example.com", "tier": "FREE", "valid_until": "",
        })

    def test_logged_out(self):
        parsed = main.parse_license(main.NOT_LOGGED_IN_RC, fixture("license-logged-out.txt"))
        self.assertFalse(parsed["logged_in"])
        # Said with exit code 0 too, it is still a logout.
        self.assertFalse(main.parse_license(0, fixture("license-logged-out.txt"))["logged_in"])

    def test_unknown_output_is_not_logged_out(self):
        self.assertIsNone(main.parse_license(0, "Account: user@example.com (Premium)"))
        self.assertIsNone(main.parse_license(0, ""))

    def test_failed_command_is_not_a_logout(self):
        # Before 0.9.0 any failed run showed the login screen; no network is not a logout.
        self.assertIsNone(main.parse_license(1, "network unreachable"))
        self.assertIsNone(main.parse_license(124, "timed out after 30s: license"))


class LocationsTest(unittest.TestCase):
    def test_table(self):
        found = main.parse_locations(fixture("list-locations.txt"))
        self.assertEqual(len(found), 81)
        self.assertEqual(found[0], {"iso": "KR", "country": "South Korea", "city": "Seoul", "ping": 19})
        self.assertIn({"iso": "IN", "country": "India", "city": "Mumbai (Virtual)", "ping": 68}, found)
        self.assertIn({"iso": "US", "country": "United States", "city": "New York", "ping": 219}, found)
        # The header row is not a location.
        self.assertNotIn("ISO", [loc["iso"] for loc in found])

    def test_logged_out(self):
        self.assertEqual(main.parse_locations(fixture("list-locations-logged-out.txt")), [])


class KeepLastStateTest(unittest.TestCase):
    """refresh_status, refresh_license and list_locations with output in no known form."""

    def setUp(self):
        self.old_state = main.state
        main.state = main.State()
        self.addCleanup(setattr, main, "state", self.old_state)
        self.answers = []
        self.patch = mock.patch.object(main, "run_cli", self.fake_run_cli)
        self.patch.start()
        self.addCleanup(self.patch.stop)

    async def fake_run_cli(self, *args, timeout=30, log_output=True):
        return self.answers.pop(0)

    def run_status(self, rc, out):
        self.answers.append((rc, out))
        asyncio.run(main.refresh_status())

    def test_status_kept_and_logged_once(self):
        self.run_status(0, fixture("status-connected.txt"))
        connected = dict(main.state.status)
        with self.assertLogs(main.log, "WARNING") as logs:
            self.run_status(0, "Tunnel: up, user user@example.com")
            self.run_status(0, "Tunnel: up, user user@example.com")
        self.assertEqual(main.state.status, connected)
        self.assertEqual(len(logs.records), 1)
        self.assertIn("unrecognized status output", logs.output[0])
        self.assertIn("<email>", logs.output[0])
        self.assertNotIn("user@example.com", logs.output[0])
        self.assertEqual(main.snapshot()["unknown_output"], ["status"])
        # Known output again: taken, and the next unknown one is logged again.
        self.run_status(0, fixture("status-disconnected.txt"))
        self.assertFalse(main.state.status["connected"])
        self.assertEqual(main.snapshot()["unknown_output"], [])
        with self.assertLogs(main.log, "WARNING") as logs:
            self.run_status(0, "Tunnel: down")
        self.assertEqual(len(logs.records), 1)

    def test_license_kept(self):
        self.answers.append((0, fixture("license-premium.txt")))
        asyncio.run(main.refresh_license(force=True))
        logged_in = dict(main.state.license)
        self.answers.append((0, "Account: someone (Premium)"))
        with self.assertLogs(main.log, "WARNING"):
            asyncio.run(main.refresh_license(force=True))
        self.assertEqual(main.state.license, logged_in)
        self.assertEqual(main.snapshot()["unknown_output"], ["license"])
        self.answers.append((main.NOT_LOGGED_IN_RC, fixture("license-logged-out.txt")))
        asyncio.run(main.refresh_license(force=True))
        self.assertFalse(main.state.license["logged_in"])
        self.assertEqual(main.snapshot()["unknown_output"], [])

    def test_license_kept_when_the_run_fails(self):
        self.answers.append((0, fixture("license-premium.txt")))
        asyncio.run(main.refresh_license(force=True))
        logged_in = dict(main.state.license)
        self.answers.append((1, "network unreachable"))
        with self.assertNoLogs(main.log, "WARNING"):
            asyncio.run(main.refresh_license(force=True))
        self.assertEqual(main.state.license, logged_in)
        self.assertEqual(main.snapshot()["unknown_output"], [])
        # Asked again sooner than a good answer would wait.
        self.assertLess(main.state.license_at, main.time.monotonic() - main.LICENSE_CACHE_SEC + 16)

    def test_locations_kept(self):
        self.answers.append((0, fixture("list-locations.txt")))
        first = asyncio.run(main.Plugin().list_locations(True))
        self.assertEqual(len(first), 81)
        self.answers.append((0, "Seoul, Tokyo, Taipei"))
        with self.assertLogs(main.log, "WARNING"):
            kept = asyncio.run(main.Plugin().list_locations(True))
        self.assertEqual(kept, first)
        self.assertEqual(main.snapshot()["unknown_output"], ["list-locations"])
        # A failed or empty run is not "unknown output".
        self.answers.append((1, "network unreachable"))
        asyncio.run(main.Plugin().list_locations(True))
        self.assertEqual(main.snapshot()["unknown_output"], ["list-locations"])
        self.answers.append((0, fixture("list-locations.txt")))
        asyncio.run(main.Plugin().list_locations(True))
        self.assertEqual(main.snapshot()["unknown_output"], [])


if __name__ == "__main__":
    unittest.main()
