// The panel drawn for each state the backend can be in, in one language: what
// stub_check.py checked in Steam before 0.9.0. panel-ko.test.mjs and
// panel-en.test.mjs run these, each in its own process, as the language is
// chosen once when the plugin loads.

import assert from "node:assert/strict";
import { test } from "node:test";
import "./src-hooks.mjs";
import { asked } from "./fake-decky-api.mjs";
import { buttons, elements, mount, openers, sections, texts } from "./render.mjs";

export async function panelTests(locale, lang) {
    globalThis.window = globalThis;
    window.LocalizationManager = { m_rgLocalesToUse: [locale] };

    const { STRINGS } = await import("../../../src/strings.ts");
    const { App } = await import("../../../src/panel.ts");
    const { LocationPicker } = await import("../../../src/picker.ts");
    const { PluginListIcon, rememberLocations, rememberState, setHeaderWorks } = await import("../../../src/watch.ts");
    const { LANG } = await import("../../../src/shared.ts");
    const { translate } = await import("../../../src/pure.ts");
    const t = (key, vars) => translate(STRINGS, lang, key, vars);

    const base = {
        installed: true, version: "v1.8.3", busy: "", error: "", ready: true, verified: true,
        status: { connected: false, location: "", mode: "" },
        license: { logged_in: true, email: "user@example.com", tier: "FREE", valid_until: "2027-01-01" },
        login: { active: false, url: "", code: "", output: "", qr: [] },
        prefs: { auto_connect: false, location: "TOKYO", favorites: ["TOKYO", "SEOUL"] },
        update: { latest: "v1.8.3", available: false, checked: true },
    };
    const connected = { ...base, status: { connected: true, location: "TOKYO", mode: "TUN" } };
    const locations = [
        { iso: "JP", country: "JAPAN", city: "TOKYO", ping: 30 },
        { iso: "KR", country: "SOUTH KOREA", city: "SEOUL", ping: 20 },
        { iso: "US", country: "UNITED STATES", city: "SEATTLE", ping: 120 },
    ];
    const loggedOut = { ...base, license: { logged_in: false } };

    // A fresh panel for the state, as it opens with the state the backend last gave.
    const open = (state) => {
        rememberState(state);
        rememberLocations(state ? locations : []);
        return mount(App);
    };
    const draw = (state) => open(state).draw();
    const say = (tree) => texts(tree);
    const button = (tree, text) => buttons(tree).find((b) => b.text === text);
    // No text looks like a key t() could not find.
    const noKeys = (tree) => assert.deepEqual(say(tree).filter((x) => /^[a-z_]+(\.[a-z_]+)+$/.test(x)), []);

    test(`${lang}: the language follows Steam's`, () => {
        assert.equal(LANG, lang);
    });

    test(`${lang}: nothing from the backend yet`, () => {
        const tree = draw(null);
        assert.deepEqual(say(tree), [t("loading")]);
    });

    test(`${lang}: CLI not installed`, () => {
        const tree = draw({ ...base, installed: false });
        noKeys(tree);
        assert.deepEqual(sections(tree), ["install"]);
        assert.ok(button(tree, t("install.button")));
        assert.deepEqual(openers(tree), []);
        const busy = draw({ ...base, installed: false, busy: "installing" });
        assert.equal(button(busy, t("busy.installing")).node.props.disabled, true);
    });

    test(`${lang}: CLI refused (blocked)`, () => {
        const tree = draw({ ...base, verified: false, blocked: true, error: { code: "cli_unverified", detail: "sig_invalid" } });
        noKeys(tree);
        assert.deepEqual(sections(tree), ["error", "blocked"]);
        // The detail is an error code too, shown as its text.
        assert.ok(say(tree).includes(`${t("err.cli_unverified")}: ${t("err.sig_invalid")}`));
        const other = draw({ ...base, verified: false, blocked: true, error: { code: "cli_unverified", detail: "sig_unknown_key" } });
        noKeys(other);
        assert.ok(say(other).includes(`${t("err.cli_unverified")}: ${t("err.sig_unknown_key")}`));
        assert.ok(say(tree).includes(t("signature.none")));
        assert.ok(button(tree, t("update.reinstall")));
        assert.deepEqual(openers(tree), ["uninstall"]);
        assert.ok(!say(tree).includes(t("login.button")));
        const busy = draw({ ...base, verified: false, blocked: true, busy: "updating" });
        assert.equal(button(busy, t("busy.updating")).node.props.disabled, true);
    });

    test(`${lang}: first check not finished`, () => {
        const tree = draw({ ...loggedOut, ready: false });
        noKeys(tree);
        assert.deepEqual(sections(tree), ["checking"]);
        assert.deepEqual(say(tree), [t("checking")]);
    });

    test(`${lang}: logged out`, () => {
        const tree = draw(loggedOut);
        noKeys(tree);
        assert.deepEqual(sections(tree), ["login", "uninstall"]);
        assert.ok(button(tree, t("login.button")));
        assert.deepEqual(openers(tree), ["uninstall"]);
    });

    test(`${lang}: login started, waiting for the link`, () => {
        const tree = draw({ ...loggedOut, login: { active: true, url: "", output: "1\n2\n3\n4" } });
        noKeys(tree);
        assert.deepEqual(sections(tree), ["login"]);
        assert.ok(say(tree).includes(t("login.waiting")));
        assert.ok(say(tree).includes("2\n3\n4"));
        assert.ok(button(tree, t("cancel")));
    });

    test(`${lang}: login link and code`, () => {
        const url = "https://auth.adguard.com/x?device_code=1&user_code=ABCD-EFGH";
        const tree = draw({ ...loggedOut, login: { active: true, url, code: "ABCD-EFGH", output: "", qr: ["101", "010", "101"] } });
        noKeys(tree);
        assert.deepEqual(say(tree), [t("login.title"), t("login.instructions"), "ABCD-EFGH", t("login.open"), url, t("cancel")]);
        assert.ok(elements(tree).some((node) => node.type === "svg" && node.props.width === 180));
        assert.deepEqual(openers(tree), []);
    });

    test(`${lang}: logged in, disconnected`, () => {
        const tree = draw(base);
        noKeys(tree);
        assert.deepEqual(sections(tree), ["vpn", "favorites", "settings", "account", "update"]);
        assert.ok(say(tree).includes(t("status.disconnected")));
        assert.equal(button(tree, t("vpn.toggle")).node.props.checked, false);
        assert.deepEqual(openers(tree), ["location", "logout", "uninstall"]);
        // Focusing the switch scrolls the panel to its top (focus.ts TopGroup).
        assert.ok(elements(tree).some((node) => node.props.scrollIntoViewWhenChildFocused === "force"));
        assert.ok(say(tree).includes(t("signature.ok")));
        assert.ok(!button(tree, t("update.reinstall")));
        // The selected location is marked among the favorites, and the pinned line is not drawn.
        assert.ok(say(tree).includes("✓"));
        assert.equal(elements(tree).find((node) => node.props.key === "pin").props.children.filter(Boolean).length, 0);
    });

    test(`${lang}: logged in, connected`, () => {
        const tree = draw(connected);
        noKeys(tree);
        assert.ok(say(tree).includes(t("status.connected", { location: "Tokyo" })));
        assert.equal(button(tree, t("vpn.toggle")).node.props.checked, true);
        assert.ok(say(tree).includes("●"));
    });

    test(`${lang}: busy shows what runs, and disables the switch`, () => {
        const tree = draw({ ...connected, busy: "disconnecting" });
        assert.ok(say(tree).includes(t("busy.disconnecting") + "…"));
        assert.equal(button(tree, t("vpn.toggle")).node.props.disabled, true);
    });

    test(`${lang}: an error shows above the rest, with Close`, () => {
        const tree = draw({ ...base, error: { code: "connect_failed", detail: "x" } });
        noKeys(tree);
        assert.equal(sections(tree)[0], "error");
        assert.ok(say(tree).includes(`${t("err.connect_failed")}: x`));
        // An install refused for a key not in the keyring.
        const key = draw({ ...base, error: { code: "sig_unknown_key", detail: "" } });
        noKeys(key);
        assert.ok(say(key).includes(t("err.sig_unknown_key")));
        assert.ok(t("err.sig_unknown_key").includes(lang === "ko" ? "플러그인 업데이트" : "plugin update"));
        assert.ok(button(tree, t("close")));
    });

    test(`${lang}: a new CLI version`, () => {
        const state = { ...connected, update: { latest: "v1.9.0", available: true, checked: true } };
        const tree = draw(state);
        noKeys(tree);
        assert.equal(sections(tree)[0], "update-notice");
        assert.ok(say(tree).includes(t("update.notice", { latest: "v1.9.0" })));
        assert.ok(button(tree, t("update.to", { version: "v1.9.0" }) + t("update.reconnect")));
        assert.ok(!sections(draw({ ...state, busy: "updating" })).includes("update-notice"));
    });

    test(`${lang}: output the backend could not read`, () => {
        const tree = draw({ ...connected, unknown_output: ["status"] });
        noKeys(tree);
        assert.deepEqual(sections(tree).slice(0, 2), ["unknown-output", "vpn"]);
        assert.ok(say(tree).includes(t("output.unknown")));
        // The last state stays on screen with it.
        assert.ok(say(tree).includes(t("status.connected", { location: "Tokyo" })));
        const out = draw({ ...loggedOut, unknown_output: ["license"] });
        assert.deepEqual(sections(out), ["unknown-output", "login", "uninstall"]);
        assert.ok(!sections(draw({ ...base, unknown_output: [] })).includes("unknown-output"));
        assert.ok(!sections(draw({ ...base, installed: false, unknown_output: ["status"] })).includes("unknown-output"));
    });

    test(`${lang}: not verified offers reinstalling`, () => {
        const tree = draw({ ...base, verified: false });
        noKeys(tree);
        assert.ok(say(tree).includes(t("signature.none")));
        assert.ok(button(tree, t("update.reinstall")));
    });

    test(`${lang}: reordering favorites with X, the d-pad and A`, () => {
        const panel = open(base);
        const rowOf = (tree, city) => elements(tree).find((node) => node.type === "Focusable" && node.props.key === city);
        let tree = panel.draw();
        rowOf(tree, "TOKYO").props.onSecondaryButton();
        tree = panel.draw();
        assert.ok(say(tree).includes(t("reorder.hint")));
        assert.ok(say(tree).includes("↕"));
        rowOf(tree, "TOKYO").props.onGamepadDirection({ detail: { button: 10 } });
        tree = panel.draw();
        const order = elements(tree).filter((node) => node.type === "Focusable" && node.props.key).map((node) => node.props.key);
        assert.deepEqual(order, ["SEOUL", "TOKYO"]);
        asked.length = 0;
        buttons(rowOf(tree, "TOKYO"))[0].node.props.onClick();
        assert.deepEqual(asked, [["set_favorites", ["SEOUL", "TOKYO"]]]);
        assert.ok(!say(panel.draw()).includes(t("reorder.hint")));
    });

    test(`${lang}: the location picker`, () => {
        const picker = mount(LocationPicker, {
            closeModal() {}, locations, favorites: ["TOKYO"], selected: "TOKYO", onPick() {}, onToggleFavorite() {},
        });
        let tree = picker.draw();
        noKeys(tree);
        const rows = () => buttons(tree).filter((b) => b.node.type === "DialogButton");
        assert.equal(rows().length, 4);
        assert.equal(rows()[0].text, t("fastest"));
        assert.equal(rows()[0].node.props.autoFocus, true);
        assert.deepEqual(rows().slice(1).map((b) => b.node.props.onSecondaryActionDescription),
            [t("picker.fav_remove"), t("picker.fav_add"), t("picker.fav_add")]);
        assert.ok(rows()[1].text.includes("✓ ★"));
        // Searching by the country's name in this language.
        const field = elements(tree).find((node) => node.type === "TextField");
        field.props.onChange({ target: { value: lang === "ko" ? "대한민국" : "korea" } });
        tree = picker.draw();
        assert.deepEqual(rows().map((b) => b.text.includes("Seoul")), [true]);
        field.props.onChange({ target: { value: "zz" } });
        tree = picker.draw();
        assert.ok(say(tree).includes(t("picker.empty")));
    });

    test(`${lang}: the top bar icon's setting shows only where the icon can`, () => {
        const state = { ...base, prefs: { ...base.prefs, top_bar_icon: true } };
        assert.equal(button(draw(state), t("topbar.label")), undefined);
        setHeaderWorks(true);
        try {
            const { node } = button(draw(state), t("topbar.label"));
            assert.equal(node.props.checked, true);
            asked.length = 0;
            node.props.onChange(false);
            assert.deepEqual(asked, [["set_top_bar_icon", false]]);
            noKeys(draw(state));
        }
        finally {
            setHeaderWorks(false);
        }
    });

    test(`${lang}: the plugin list icon`, () => {
        rememberState(connected);
        assert.equal(mount(PluginListIcon).draw().props.style.color, "#67d28c");
        rememberState(base);
        assert.equal(mount(PluginListIcon).draw().props.style.color, undefined);
        // The check is a hole in the shield, so it follows a focused row's inverted colours.
        const svg = elements(mount(PluginListIcon).draw()).find((e) => e.type === "svg");
        assert.equal(svg.props.fill, "currentColor");
        const paths = elements(svg).filter((e) => e.type === "path");
        assert.equal(paths.length, 1);
        assert.equal(paths[0].props.fill, undefined);
        assert.equal(paths[0].props.fillRule, "evenodd");
        assert.equal(paths[0].props.d.match(/M/g).length, 2);
        // The drop toast's text (watch.ts) is there in this language.
        assert.equal(t("toast.dropped"), lang === "ko" ? "VPN 연결이 끊겼습니다" : "VPN disconnected");
    });
}
