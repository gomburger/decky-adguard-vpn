"""The drop watch: while the VPN is connected, and only then, the backend looks
every WATCH_SEC whether its service still runs without running the CLI (vpn.pid,
the process's executable, the interface), confirms with `status` when it looks
gone, and counts a drop the frontend toasts. Work that disconnects (the user, an
update, removing the CLI) and a connection only the cache remembers never count.

Run with:  python3 -I -m unittest discover -s tests
"""

import asyncio
import json
import os
import shutil
import tempfile
import unittest
from unittest import mock

from support import FIXTURES as ALL_FIXTURES, main

FIXTURES = os.path.join(ALL_FIXTURES, "cli-1.8.3")
CONNECTED = "Connected to SEOUL in TUN mode, running on tun0"
DISCONNECTED = "VPN is disconnected"


def run(scenario):
    asyncio.run(asyncio.wait_for(scenario, 5))


class Folders(unittest.TestCase):
    """CLI_DATA, RUN_DIR, /proc and /sys/class/net in a temporary folder."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="adguard-vpn-watch-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        old_root = main.DATA_ROOT
        main.set_data_root(os.path.join(self.tmp, "root"))
        self.addCleanup(main.set_data_root, old_root)
        os.makedirs(main.CLI_DATA)
        for name, path in (("RUN_DIR", "run"), ("PROC_DIR", "proc"), ("NET_DIR", "net")):
            os.makedirs(os.path.join(self.tmp, path))
            patcher = mock.patch.object(main, name, os.path.join(self.tmp, path))
            patcher.start()
            self.addCleanup(patcher.stop)
        self.old_state = main.state
        main.state = main.State()
        self.addCleanup(setattr, main, "state", self.old_state)

    def service(self, pid=4242, exe=None, interface="tun0"):
        """A running service as the CLI leaves it: vpn.pid, the process, its interface."""
        with open(os.path.join(main.CLI_DATA, "vpn.pid"), "w") as f:
            f.write(f"{pid}\n")
        os.makedirs(os.path.join(main.PROC_DIR, str(pid)), exist_ok=True)
        os.symlink(exe or main.run_paths()[0], os.path.join(main.PROC_DIR, str(pid), "exe"))
        if interface:
            os.makedirs(os.path.join(main.NET_DIR, interface), exist_ok=True)
        main.state.interface = "tun0"


class ServiceRunningTest(Folders):
    def test_running(self):
        self.service()
        self.assertTrue(main.service_running())

    def test_replaced_copy_still_counts(self):
        # A reload or update replaces the copy while the service keeps the old file.
        self.service(exe=main.run_paths()[0] + " (deleted)")
        self.assertTrue(main.service_running())

    def test_no_pid_file(self):
        self.assertFalse(main.service_running())

    def test_process_gone(self):
        self.service()
        shutil.rmtree(os.path.join(main.PROC_DIR, "4242"))
        self.assertFalse(main.service_running())

    def test_pid_of_another_program(self):
        self.service(exe="/usr/bin/sleep")
        self.assertFalse(main.service_running())

    def test_interface_gone(self):
        self.service(interface="")
        self.assertFalse(main.service_running())

    def test_pid_file_link_or_junk(self):
        pid = os.path.join(main.CLI_DATA, "vpn.pid")
        other = os.path.join(self.tmp, "other")
        with open(other, "w") as f:
            f.write("4242")
        os.symlink(other, pid)
        self.assertIsNone(main.read_pid(pid))
        os.unlink(pid)
        for text in ("", "abc", "-1", "0", "99999999999", "42 43"):
            with open(pid, "w") as f:
                f.write(text)
            self.assertIsNone(main.read_pid(pid), text)
        os.unlink(pid)
        os.mkfifo(pid)
        self.assertIsNone(main.read_pid(pid))


class FakeCli:
    def __init__(self):
        self.status = DISCONNECTED
        self.status_rc = 0

    async def run(self, *args, timeout=30, log_output=True):
        if args[0] == "connect":
            self.status = CONNECTED
            return 0, "Successfully Connected to SEOUL"
        if args[0] == "disconnect":
            self.status = DISCONNECTED
            return 0, "VPN stopped"
        if args[0] == "status":
            return self.status_rc, self.status
        return 0, ""


class FakeDecky:
    def __init__(self):
        self.sent = []

    async def emit(self, event, *args):
        self.sent.append((event, *args))


class DropTest(Folders):
    def setUp(self):
        super().setUp()
        main.state.prefs["location"] = "SEOUL"
        self.cli = FakeCli()
        self.decky = FakeDecky()
        self.save_cache = mock.Mock()
        for name, value in (("run_cli", self.cli.run), ("save_cache", self.save_cache),
                            ("save_prefs", lambda: None), ("decky", self.decky)):
            patcher = mock.patch.object(main, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.plugin = main.Plugin()

    async def connect(self):
        await self.plugin.connect()
        self.assertTrue(main.state.status["connected"])
        self.assertEqual(main.state.interface, "tun0")

    def test_lost_connection_counts_once_and_is_sent(self):
        async def scenario():
            await self.connect()
            self.cli.status = DISCONNECTED  # the service died
            await main.refresh_status()
            await main.refresh_status()
            self.assertEqual(main.state.drops, 1)
            self.save_cache.assert_called_once_with()  # not "connected" after a restart
            self.assertEqual(main.snapshot()["drops"], 1)
            await asyncio.sleep(0)
            sent = [args[0] for event, *args in self.decky.sent if event == "state_changed"]
            self.assertEqual([s["status"]["connected"] for s in sent], [True, False])
            self.assertEqual(sent[-1]["drops"], 1)
            self.assertTrue(sent[-1]["events"])
            self.assertLess(sent[0]["seq"], sent[-1]["seq"])
        with self.assertLogs(main.log, "WARNING"):
            run(scenario())

    def test_event_carries_no_account_or_login(self):
        # Decky may log an event it could not deliver, arguments and all.
        main.state.license = {"logged_in": True, "email": "someone@example.org", "tier": "PREMIUM",
                              "valid_until": "2030-01-01"}

        async def scenario():
            await self.connect()
            main.state.login = {"active": True, "url": "https://auth.adguard.com/x?user_code=ABCD-EFGH",
                                "code": "ABCD-EFGH", "output": "user_code=ABCD-EFGH", "qr": []}
            main.publish()
            await asyncio.sleep(0)
        run(scenario())
        self.assertTrue(self.decky.sent)
        for event, *args in self.decky.sent:
            text = json.dumps(args)
            self.assertIsNone(main.EMAIL_ANY_RE.search(text), text)
            self.assertIsNone(main.USER_CODE_ANY_RE.search(text), text)
            self.assertNotIn("ABCD-EFGH", text)
            self.assertEqual(set(args[0]), {"seq", "events", "boot", "drops", "installed", "status"})
        # The full state, asked for, still has the account; both name the same backend run.
        self.assertEqual(main.snapshot()["license"]["email"], "someone@example.org")
        self.assertEqual(main.snapshot()["boot"], self.decky.sent[0][1]["boot"])

    def test_failed_status_is_not_a_drop(self):
        async def scenario():
            await self.connect()
            self.cli.status_rc, self.cli.status = 124, "timed out after 15s: status"
            await main.refresh_status()
            self.assertTrue(main.state.status["connected"])
            self.assertEqual(main.state.drops, 0)
            self.assertEqual(main.snapshot()["unknown_output"], [])
            # Once it answers again, a real drop still counts.
            self.cli.status_rc, self.cli.status = 0, DISCONNECTED
            await main.refresh_status()
            self.assertEqual(main.state.drops, 1)
        with self.assertLogs(main.log, "WARNING") as logs:
            run(scenario())
        self.assertEqual([r.getMessage() for r in logs.records if r.levelname == "WARNING"], ["VPN connection lost"])

    def test_user_disconnect_is_not_a_drop(self):
        async def scenario():
            await self.connect()
            await self.plugin.disconnect()
            self.assertFalse(main.state.status["connected"])
            self.assertEqual(main.state.drops, 0)
        run(scenario())

    def test_work_that_disconnects_is_not_a_drop(self):
        async def scenario():
            await self.connect()
            self.assertTrue(main.claim("updating"))
            self.cli.status = DISCONNECTED
            await main.refresh_status()
            main.finish_work()
            self.assertEqual(main.state.drops, 0)
        run(scenario())

    def test_older_read_is_not_a_drop(self):
        async def scenario():
            await self.connect()
            seq = main.state.work_seq
            self.assertTrue(main.claim("disconnecting"))
            main.finish_work()
            self.cli.status = DISCONNECTED
            await main.refresh_status(seq)
            self.assertTrue(main.state.status["connected"])
            self.assertEqual(main.state.drops, 0)
        run(scenario())

    def test_connection_only_cached_is_not_a_drop(self):
        async def scenario():
            # As Plugin._main loads it from cache.json at boot.
            main.state.status = {"connected": True, "location": "SEOUL", "mode": "TUN"}
            await main.refresh_status()
            self.assertFalse(main.state.status["connected"])
            self.assertEqual(main.state.drops, 0)
            self.assertIsNone(main.state.watch)
        run(scenario())

    def test_reconnecting_keeps_the_state(self):
        async def scenario():
            await self.connect()
            for out in ("Connection lost. Waiting to reconnect to SEOUL in TUN mode",
                        "Reconnecting to SEOUL in TUN mode", "VPN is starting"):
                self.cli.status = out
                await main.refresh_status()
                self.assertTrue(main.state.status["connected"], out)
            self.assertEqual(main.state.drops, 0)
            self.assertEqual(main.snapshot()["unknown_output"], [])
        run(scenario())

    def test_watch_runs_only_while_connected(self):
        async def scenario():
            with mock.patch.object(main, "WATCH_SEC", 0.01):
                await main.refresh_status()
                self.assertIsNone(main.state.watch)  # disconnected: nothing watches
                await self.connect()
                watch = main.state.watch
                self.assertFalse(watch.done())
                self.service()
                await asyncio.sleep(0.05)
                self.assertFalse(watch.done())  # the service runs: no `status` needed
                # The service dies: the watch sees it, `status` confirms, it ends.
                os.unlink(os.path.join(main.CLI_DATA, "vpn.pid"))
                self.cli.status = DISCONNECTED
                await asyncio.wait_for(watch, 1)
                self.assertEqual(main.state.drops, 1)
                # Connected again: a new watch.
                await self.connect()
                self.assertIsNot(main.state.watch, watch)
                await self.plugin.disconnect()
                await asyncio.wait_for(main.state.watch, 1)
                self.assertEqual(main.state.drops, 1)
        with self.assertLogs(main.log, "INFO") as logs:
            run(scenario())
        said = [line.split(":", 2)[2] for line in logs.output]
        self.assertEqual(said.count("watching the VPN connection"), 2)
        self.assertEqual(said.count("stopped watching the VPN connection"), 2)

    def test_watch_waits_for_work(self):
        async def scenario():
            with mock.patch.object(main, "WATCH_SEC", 0.01):
                await self.connect()
                self.assertTrue(main.claim("updating"))
                self.cli.status = DISCONNECTED
                await asyncio.sleep(0.05)
                self.assertEqual(self.cli.status, DISCONNECTED)
                self.assertTrue(main.state.status["connected"])  # not read during the work
                main.finish_work()
                await asyncio.wait_for(main.state.watch, 1)
                self.assertEqual(main.state.drops, 1)
        with self.assertLogs(main.log, "INFO"):
            run(scenario())


class WithoutDeckyTest(unittest.TestCase):
    def test_no_events_without_decky(self):
        with mock.patch.object(main, "decky", None):
            first, second = main.snapshot(), main.snapshot()
            self.assertFalse(first["events"])
            self.assertLess(first["seq"], second["seq"])
            main.publish()  # nothing to send with

    def test_interface_from_status(self):
        with open(os.path.join(FIXTURES, "status-connected.txt"), encoding="utf-8") as f:
            out = main.clean(f.read())
        self.assertEqual(main.INTERFACE_RE.search(out).group(1), "tun0")
        self.assertIsNone(main.INTERFACE_RE.search("running on ../x"))


if __name__ == "__main__":
    unittest.main()
