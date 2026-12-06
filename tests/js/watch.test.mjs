// The drop toast and the list icon from states answered or told by event, while the
// plugin is loaded (watch.ts): a toast for each drop the backend counted, none for
// the first state or an old one, and asking while connected only without events.

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import "./support/src-hooks.mjs";
import { answers, asked, emit, listeners, toasts } from "./support/fake-decky-api.mjs";
import { mount } from "./support/render.mjs";

globalThis.window = globalThis;
window.LocalizationManager = { m_rgLocalesToUse: ["ko"] };
mock.timers.enable({ apis: ["setInterval", "setTimeout"] });

const { PluginListIcon, cachedState, rememberState, startWatching, stopWatching } = await import("../../src/watch.ts");

const base = { installed: true, events: true, drops: 0, status: { connected: false } };
const up = (seq, drops = 0, more = {}) => ({ ...base, seq, drops, status: { connected: true }, ...more });
const down = (seq, drops = 0, more = {}) => ({ ...base, seq, drops, ...more });
const iconColor = () => mount(PluginListIcon).draw().props.style.color;
const settle = () => new Promise((resolve) => setImmediate(resolve));
const statesAsked = () => asked.filter(([name]) => name === "get_state").length;

test("the first state only sets what counts as new", async () => {
    answers.get_state = async () => up(10, 3);
    startWatching();
    await settle();
    assert.equal(listeners.get("state_changed").size, 1);
    assert.deepEqual(toasts, []);
    assert.equal(cachedState().seq, 10);
});

test("a drop told by event raises one toast and turns the icon off", () => {
    emit("state_changed", down(20, 4));
    assert.deepEqual(toasts, [{ title: "AdGuard VPN", body: "VPN 연결이 끊겼습니다" }]);
    assert.equal(iconColor(), undefined);
    // The same count again, or an answer older than the event, changes nothing.
    rememberState(down(21, 4));
    rememberState(up(15, 3));
    assert.equal(toasts.length, 1);
    assert.equal(cachedState().seq, 21);
});

test("a reloaded backend counts from 0 again", () => {
    rememberState(up(30, 0));
    assert.equal(toasts.length, 1);
    rememberState(down(31, 1));
    assert.equal(toasts.length, 2);
});

test("without events, the state is asked for only while connected", async () => {
    const before = statesAsked();
    answers.get_state = async () => up(41, 1, { events: false });
    rememberState(up(40, 1, { events: false }));
    mock.timers.tick(15000);
    await settle();
    assert.equal(statesAsked(), before + 1);
    answers.get_state = async () => down(43, 1, { events: false });
    mock.timers.tick(15000);
    await settle();
    assert.equal(statesAsked(), before + 2);
    // Disconnected: no more asking.
    mock.timers.tick(60000);
    assert.equal(statesAsked(), before + 2);
    // With events, connected needs no asking either.
    rememberState(up(50, 1));
    mock.timers.tick(60000);
    assert.equal(statesAsked(), before + 2);
});

test("the list icon asks again only without events", async () => {
    // The stand-in renderer runs no effects; run the icon's at once here.
    const cleanups = [];
    const useEffect = globalThis.SP_REACT.useEffect;
    globalThis.SP_REACT.useEffect = (effect) => { cleanups.push(effect()); };
    try {
        for (const [events, times] of [[true, 1], [false, 2]]) {
            answers.get_state = async () => down(100 + times, 1, { events });
            const before = statesAsked();
            mount(PluginListIcon).draw();
            await settle();
            mock.timers.tick(2500);
            await settle();
            assert.equal(statesAsked() - before, times, `events: ${events}`);
            cleanups.splice(0).forEach((cleanup) => cleanup?.());
        }
    }
    finally {
        globalThis.SP_REACT.useEffect = useEffect;
    }
});

test("an event keeps the account the last state had", () => {
    rememberState(up(200, 1, { license: { logged_in: true, email: "user@example.com" } }));
    emit("state_changed", { seq: 201, events: true, drops: 1, installed: true, status: { connected: false } });
    assert.equal(cachedState().license.email, "user@example.com");
    assert.equal(cachedState().status.connected, false);
    assert.equal(iconColor(), undefined);
});

test("a drop in a restarted backend is not missed", () => {
    rememberState(up(210, 3, { boot: "first" }));
    const before = toasts.length;
    // The backend restarted and counted one drop before the frontend heard of it.
    emit("state_changed", { seq: 211, events: true, boot: "second", drops: 1, installed: true, status: { connected: false } });
    assert.equal(toasts.length, before + 1);
    // Within the same run, the count goes on as before.
    emit("state_changed", { seq: 212, events: true, boot: "second", drops: 1, installed: true, status: { connected: false } });
    assert.equal(toasts.length, before + 1);
});

test("unloading stops listening and asking", () => {
    rememberState(up(300, 1, { events: false }));
    stopWatching();
    assert.equal(listeners.get("state_changed").size, 0);
    const before = statesAsked();
    mock.timers.tick(60000);
    assert.equal(statesAsked(), before);
});
