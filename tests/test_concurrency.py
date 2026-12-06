"""Work that changes the CLI's files or the VPN's state runs one at a time: a
request that comes while other work runs is refused at once, not queued, and a
background read that started before such work does not overwrite its result.

Run with:  python3 -I -m unittest discover -s tests
"""

import asyncio
import threading
import unittest
from unittest import mock

from support import main

real_sleep = asyncio.sleep


def run(scenario):
    """Run a test's scenario; work stuck waiting for a lock fails it instead of hanging."""
    asyncio.run(asyncio.wait_for(scenario, 5))


async def turn():
    """Let the tasks that can run, run."""
    for _ in range(5):
        await real_sleep(0)


class FakeCli:
    """Stands in for run_cli. hold(command) stops the next run of that command
    after it has read the VPN's state, until the test lets it go."""

    def __init__(self):
        self.connected = False
        self.calls = []
        self.held = {}

    def hold(self, command):
        started, go = asyncio.Event(), asyncio.Event()
        self.held[command] = (started, go)
        return started, go

    async def run(self, *args, timeout=30, log_output=True):
        command = args[0]
        self.calls.append(args)
        # What it prints is decided when it runs, before any hold.
        status = ("Connected to SEOUL in TUN mode, running on tun0" if self.connected
                  else "VPN is disconnected")
        if command in self.held:
            started, go = self.held.pop(command)
            started.set()
            await go.wait()
        if command == "connect":
            self.connected = True
            return 0, "Successfully Connected"
        if command == "disconnect":
            self.connected = False
            return 0, "VPN stopped"
        if command == "status":
            return 0, status
        if command == "license":
            return 0, "Logged in as user@example.com\nYou are using the PREMIUM version"
        return 0, ""

    def ran(self, command):
        return [args for args in self.calls if args[0] == command]


class Concurrency(unittest.TestCase):
    def setUp(self):
        self.old_state = main.state
        main.state = main.State()
        main.state.prefs["location"] = "SEOUL"
        self.addCleanup(setattr, main, "state", self.old_state)
        self.cli = FakeCli()
        for name, value in (("run_cli", self.cli.run), ("save_cache", lambda: None), ("save_prefs", lambda: None)):
            patcher = mock.patch.object(main, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.plugin = main.Plugin()

    def blocking(self, name, result=None):
        """Replace a function run in a worker thread with one that waits for the
        returned Event before it returns `result`."""
        go = threading.Event()

        def wait(*args, **kwargs):
            go.wait(5)
            return result
        patcher = mock.patch.object(main, name, wait)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(go.set)
        return go

    async def until(self, check):
        for _ in range(500):
            if check():
                return
            await real_sleep(0.01)
        self.fail("did not happen")

    def test_connect_refused_while_updating(self):
        go = self.blocking("install_cli_blocking", "v1.8.4")

        async def scenario():
            self.assertEqual((await self.plugin.update_cli())["busy"], "updating")
            await turn()
            shown = await self.plugin.connect("TOKYO")
            self.assertEqual(shown["busy"], "updating")
            self.assertEqual(self.cli.ran("connect"), [])
            self.assertEqual(main.state.prefs["location"], "SEOUL")
            go.set()
            await self.until(lambda: not main.state.busy)
            # Free again: the next request runs.
            await self.plugin.connect("TOKYO")
            self.assertEqual(self.cli.ran("connect"), [("connect", "-y", "-l", "TOKYO")])
            self.assertTrue(main.state.status["connected"])
        run(scenario())

    def test_install_refused_while_uninstalling(self):
        patcher = mock.patch.object(main, "remove_run_copy", lambda: None)
        patcher.start()
        self.addCleanup(patcher.stop)
        go = self.blocking("remove_cli_files_blocking")

        async def scenario():
            uninstall = asyncio.create_task(self.plugin.uninstall_cli())
            await turn()
            self.assertEqual(main.state.busy, "uninstalling")
            install = self.blocking("install_cli_blocking", "v1.8.3")
            shown = await self.plugin.install_cli()
            self.assertEqual(shown["busy"], "uninstalling")
            self.assertEqual(len(main.state.tasks), 0)
            go.set()
            await uninstall
            self.assertEqual(main.state.busy, "")
            await self.plugin.install_cli()
            self.assertEqual(main.state.busy, "installing")
            install.set()
            await self.until(lambda: not main.state.busy)
        run(scenario())

    def test_location_not_changed_during_connect(self):
        async def scenario():
            started, go = self.cli.hold("connect")
            connecting = asyncio.create_task(self.plugin.connect("TOKYO"))
            await started.wait()
            self.assertEqual(main.state.prefs["location"], "TOKYO")
            self.assertEqual((await self.plugin.set_location("SEATTLE"))["prefs"]["location"], "TOKYO")
            self.assertEqual((await self.plugin.connect("SEATTLE"))["prefs"]["location"], "TOKYO")
            go.set()
            await connecting
            self.assertEqual(self.cli.ran("connect"), [("connect", "-y", "-l", "TOKYO")])
            self.assertEqual(main.state.prefs["location"], "TOKYO")
            # Once it is done, the location can be set again.
            await self.plugin.set_location("SEATTLE")
            self.assertEqual(main.state.prefs["location"], "SEATTLE")
        run(scenario())

    def test_refused_connect_does_not_save_its_location(self):
        async def scenario():
            self.assertTrue(main.claim("updating"))
            await self.plugin.connect("TOKYO")
            self.assertEqual(main.state.prefs["location"], "SEOUL")
            main.finish_work()
        run(scenario())

    def test_older_refresh_does_not_overwrite_a_connect(self):
        async def scenario():
            with mock.patch.object(main.os.path, "isfile", lambda path: True):
                main.state.version = "v1.8.3"
                started, go = self.cli.hold("status")
                refresh = asyncio.create_task(main.refresh_all())
                await started.wait()  # read "disconnected", not yet back
                await self.plugin.connect("SEOUL")
                self.assertTrue(main.state.status["connected"])
                go.set()
                await refresh
            self.assertTrue(main.state.status["connected"])
        run(scenario())

    def test_older_update_check_does_not_overwrite_an_update(self):
        release = threading.Event()

        def latest():
            release.wait(5)
            return {"tag_name": "v1.9.0"}

        async def scenario():
            main.state.version = "v1.8.3"
            with mock.patch.object(main, "latest_release", latest):
                checking = asyncio.create_task(main.quiet_update_check())
                await turn()
                self.assertTrue(main.claim("updating"))
                main.state.update = {"latest": "v1.9.0", "available": False, "checked": True}
                main.finish_work()
                release.set()
                await checking
            self.assertFalse(main.state.update["available"])
        run(scenario())

    def test_login_and_other_work_do_not_overlap(self):
        async def scenario():
            main.state.login["active"] = True
            self.assertEqual((await self.plugin.update_cli())["busy"], "")
            self.assertEqual((await self.plugin.install_cli())["busy"], "")
            self.assertEqual(self.cli.calls, [])
            # Removing the CLI ends a login instead of waiting for it.
            self.assertTrue(main.claim("uninstalling", during_login=True))
            main.finish_work()
            main.state.login["active"] = False
            started, go = self.cli.hold("disconnect")
            disconnecting = asyncio.create_task(self.plugin.disconnect())
            await started.wait()
            with mock.patch.object(main, "login_task") as login:
                shown = await self.plugin.start_login()
            login.assert_not_called()
            self.assertFalse(shown["login"]["active"])
            go.set()
            await disconnecting
        run(scenario())

    def test_auto_connect_waits_its_turn(self):
        main.state.prefs["location"] = "TOKYO"
        sleeps = []

        async def sleep(seconds):
            sleeps.append(seconds)
            main.finish_work()  # the other work is done by the next try

        async def scenario():
            self.assertTrue(main.claim("updating"))
            with mock.patch.object(main.asyncio, "sleep", sleep):
                await main.auto_connect_task()
            self.assertEqual(sleeps, [15])
            self.assertEqual(self.cli.ran("connect"), [("connect", "-y", "-l", "TOKYO")])
            self.assertEqual(main.state.busy, "")
        run(scenario())

    def test_refusals_are_logged_with_what_runs(self):
        async def scenario():
            self.assertTrue(main.claim("updating"))
            with self.assertLogs(main.log, "INFO") as logs:
                await self.plugin.disconnect()
                await self.plugin.check_update()
            self.assertEqual(logs.output, [
                "INFO:adguard-vpn:refused disconnecting: updating in progress",
                "INFO:adguard-vpn:refused check_update: updating in progress",
            ])
            main.finish_work()
        run(scenario())


if __name__ == "__main__":
    unittest.main()
