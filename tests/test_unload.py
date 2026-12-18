"""Stopping the plugin: Decky closes its side of the socket as it asks, and the plugin
has to get to _unload all the same (mend_decky_socket).

    python3 -I -m unittest discover -s tests
"""

import asyncio
import json
import socket
import sys
import threading
import types
import unittest
from unittest import mock

from support import main


class UnixSocket:
    """The loop Decky runs in the plugin's process, as in 3.3.1 and 4.0.0
    (decky_loader/localplatform/localsocket.py)."""

    def __init__(self, on_new_message):
        self.active = True
        self.on_new_message = on_new_message

    async def _read_single_line(self, reader):
        line = bytearray()
        while self.active:
            try:
                line.extend(await reader.readuntil())
            except asyncio.LimitOverrunError:
                line.extend(await reader.read(reader._limit))
                continue
            except asyncio.IncompleteReadError as err:
                line.extend(err.partial)
                break
            except asyncio.CancelledError:
                raise
            else:
                break
        return line.decode("utf-8")

    async def _listen_for_method_call(self, reader, writer):
        while self.active and self.on_new_message:
            line = await self._read_single_line(reader)
            asyncio.create_task(self.on_new_message(line)).add_done_callback(lambda task: task.exception())


class UnloadTest(unittest.TestCase):
    def setUp(self):
        self.enterContext(mock.patch.object(main, "state", main.State()))
        # A class of its own for each test: mending changes it.
        self.socket_class = type("UnixSocket", (), dict(vars(UnixSocket)))
        module = types.ModuleType(main.DECKY_SOCKET_MODULE)
        module.UnixSocket = self.socket_class
        self.enterContext(mock.patch.dict(sys.modules, {main.DECKY_SOCKET_MODULE: module}))

    def test_without_deckys_socket_nothing_is_mended(self):
        del sys.modules[main.DECKY_SOCKET_MODULE]
        self.assertFalse(main.mend_decky_socket())

    def test_mended_once(self):
        self.assertTrue(main.mend_decky_socket())
        self.assertFalse(main.mend_decky_socket())

    def test_mended_before_anything_else_starts(self):
        class Called(Exception):
            pass

        with mock.patch.object(main, "mend_decky_socket", side_effect=Called), \
                mock.patch.object(main, "prepare_storage_blocking") as prepare:
            with self.assertRaises(Called):
                asyncio.run(main.Plugin()._main())
        prepare.assert_not_called()

    def test_unloads_after_decky_closes_its_socket(self):
        """The closed socket is seen first, as when the plugin was busy as Decky asked it
        to stop. Not mended, the loop reads "" without end and _unload never starts."""
        main.mend_decky_socket()
        messages = []

        async def on_new_message(line):
            messages.append(json.loads(line))

        decky = self.socket_class(on_new_message)
        plugin_side, decky_side = socket.socketpair()
        self.addCleanup(decky_side.close)
        result = {}

        async def stop():
            reader, writer = await asyncio.open_connection(sock=plugin_side)
            listening = asyncio.create_task(decky._listen_for_method_call(reader, writer))
            helper = main.spawn(asyncio.sleep(60))
            decky_side.sendall(b'{"id": 1}\n')
            while not messages:  # calls still arrive
                await asyncio.sleep(0.01)
            decky_side.close()
            await asyncio.sleep(0.05)
            await main.Plugin()._unload()
            await asyncio.wait([helper])
            result["helper stopped"] = helper.cancelled()
            listening.cancel()
            writer.close()

        running = threading.Thread(target=asyncio.run, args=(stop(),), daemon=True)
        running.start()
        running.join(3)
        if running.is_alive():
            decky.active = False  # lets the endless loop go
            running.join(3)
            self.fail("_unload did not get its turn")
        self.assertEqual(messages, [{"id": 1}])
        self.assertEqual(result, {"helper stopped": True})


if __name__ == "__main__":
    unittest.main()
