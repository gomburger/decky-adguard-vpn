// dist/index.js loads and starts with stand-ins for what Decky and Steam put in the
// page: the built file as Decky runs it, module order and all.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const connected = [];  // the plugin names @decky/api connected with

globalThis.window = globalThis;
// What @decky/api connects through, as Decky's loader puts it in the page.
window.__DECKY_SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED_deckyLoaderAPIInit = {
    connect: (version, name) => {
        connected.push(name);
        return { _version: version, callable: () => () => new Promise(() => {}) };
    },
};
window.LocalizationManager = { m_rgLocalesToUse: ["ko"] };
globalThis.DFL = new Proxy({}, { get: (_, key) => String(key) });
globalThis.SP_REACT = { createElement: (type, props, ...children) => ({ type, props, children }) };

test("the plugin loads and starts", async () => {
    const load = (await import("../../dist/index.js")).default;
    const plugin = load();
    // Decky finds the backend by the plugin's name, as plugin.json has it.
    const manifest = JSON.parse(readFileSync(new URL("../../plugin.json", import.meta.url), "utf8"));
    assert.deepEqual(connected, [manifest.name]);
    assert.equal(plugin.name, manifest.name);
    assert.equal(typeof plugin.content.type, "function");
    assert.equal(typeof plugin.icon.type, "function");
    plugin.onDismount();
});
