// The drop toast and the icons (Steam's header, Decky's list) from states answered or told by event, while the
// plugin is loaded (watch.ts): a toast for each drop the backend counted, none for
// the first state or an old one, and asking while connected only without events.

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import "./support/src-hooks.mjs";
import { answers, asked, emit, listeners, toasts } from "./support/fake-decky-api.mjs";
import { elements, mount } from "./support/render.mjs";

globalThis.window = globalThis;
window.LocalizationManager = { m_rgLocalesToUse: ["ko"] };
mock.timers.enable({ apis: ["setInterval", "setTimeout"] });

const { HeaderIcon, PluginListIcon, cachedState, rememberState, setHeaderWorks, startWatching, stopWatching } = await import("../../src/watch.ts");
const { panel } = await import("../../src/focus.ts");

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

const header = () => mount(HeaderIcon, { name: "AdGuard VPN" }).draw();
const withIcon = (top_bar_icon) => ({ prefs: { top_bar_icon } });

test("connected shows in the header, or in the list where that is off or not possible", () => {
    rememberState(up(220, 1, withIcon(true)));
    // Steam's header not found: the list tells it.
    assert.equal(header(), null);
    assert.equal(iconColor(), "#67d28c");
    setHeaderWorks(true);
    assert.equal(header().type, "Focusable");
    assert.equal(iconColor(), undefined);
    rememberState(up(221, 1, withIcon(false)));
    assert.equal(header(), null);
    assert.equal(iconColor(), "#67d28c");
    rememberState(up(222, 1, withIcon(true)));
    // An event has no prefs: those of the last state hold.
    emit("state_changed", { seq: 223, events: true, boot: "second", drops: 1, installed: true, status: { connected: false } });
    assert.equal(header(), null);
    assert.equal(iconColor(), undefined);
    emit("state_changed", { seq: 224, events: true, boot: "second", drops: 1, installed: true, status: { connected: true } });
    assert.equal(header().type, "Focusable");
});

test("pressing the header icon opens this plugin's panel, and that press goes no further", (t) => {
    let now = 1_000_000;
    t.mock.method(Date, "now", () => now);
    const did = [];
    globalThis.DFL = { Navigation: { OpenQuickAccessMenu: (tab) => did.push(["open", tab]) } };
    globalThis.DeckyPluginLoader = { deckyState: { setActivePlugin: (name) => did.push(["plugin", name]) } };
    t.after(() => { delete globalThis.DFL; delete globalThis.DeckyPluginLoader; });
    // The panel as it is put in the page, with what it listens to.
    const heard = {};
    const { ref } = elements(panel([])).find((node) => node.props.className === "adguard-vpn-panel").props;
    ref({ addEventListener: (event, listener, capture) => { heard[event] = { listener, capture }; } });
    const pressed = () => {
        let passed = true;
        heard.vgp_onok.listener({ stopPropagation: () => { passed = false; }, preventDefault: () => {} });
        return passed;
    };
    assert.equal(heard.vgp_onok.capture, true);
    assert.equal(pressed(), true);
    header().props.onActivate();
    assert.deepEqual(did, [["plugin", "AdGuard VPN"], ["open", 999]]);
    assert.equal(pressed(), false);
    now += 150;
    assert.equal(pressed(), true);
    // Without Decky's part, its tab still opens.
    globalThis.DeckyPluginLoader = undefined;
    header().props.onActivate();
    assert.deepEqual(did.at(-1), ["open", 999]);
    ref(null);
});

test("gone while focused, the header icon leaves the focus to what is next to it", () => {
    const react = globalThis.SP_REACT;
    const { useRef, useLayoutEffect } = react;
    let ref, leave;
    react.useRef = (first) => (ref = { current: first });
    react.useLayoutEffect = (effect) => { leave = effect(); };
    try {
        let focused = 0;
        const nextElementSibling = { focus: () => focused++ };
        for (const [name, expected] of [["other", 0], ["gpfocus", 1]]) {
            header();
            ref.current = { classList: { contains: (asked) => asked === name }, nextElementSibling };
            leave();
            mock.timers.tick(1);
            assert.equal(focused, expected);
        }
    }
    finally {
        Object.assign(react, { useRef, useLayoutEffect });
    }
});

test("unloading stops listening and asking", () => {
    rememberState(up(300, 1, { events: false }));
    stopWatching();
    assert.equal(listeners.get("state_changed").size, 0);
    const before = statesAsked();
    mock.timers.tick(60000);
    assert.equal(statesAsked(), before);
});
