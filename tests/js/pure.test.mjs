// The calculations in src/pure.ts, run from the source.

import assert from "node:assert/strict";
import { test } from "node:test";
import "./support/src-hooks.mjs";

const pure = await import("../../src/pure.ts");
const { STRINGS } = await import("../../src/strings.ts");

const locations = [
    { iso: "JP", country: "JAPAN", city: "TOKYO", ping: 30 },
    { iso: "KR", country: "SOUTH KOREA", city: "SEOUL", ping: 20 },
    { iso: "US", country: "UNITED STATES", city: "NEW YORK", ping: 120 },
    { iso: "US", country: "UNITED STATES", city: "SEATTLE", ping: 130 },
];
const names = (lang) => new Intl.DisplayNames([lang], { type: "region" });
const localName = (lang) => (loc) => pure.countryName(names(lang), loc.iso);
const cities = (items) => items.map((item) => item.city);

test("Korean for a Korean Steam, English for any other", () => {
    assert.equal(pure.pickLang("ko"), "ko");
    assert.equal(pure.pickLang("ko-KR"), "ko");
    assert.equal(pure.pickLang("koreana"), "ko");
    assert.equal(pure.pickLang("en-US"), "en");
    assert.equal(pure.pickLang("ja"), "en");
    assert.equal(pure.pickLang(undefined), "en");
});

test("text falls back to English, then to the key, and fills in its values", () => {
    const strings = { en: { a: "A {x}", b: "B" }, ko: { a: "가 {x}" } };
    assert.equal(pure.translate(strings, "ko", "a", { x: 1 }), "가 1");
    assert.equal(pure.translate(strings, "ko", "b"), "B");
    assert.equal(pure.translate(strings, "ko", "c.d"), "c.d");
    assert.equal(pure.translate(strings, "en", "a"), "A {x}");
    assert.equal(pure.translate(strings, "en", "a", { y: 1 }), "A {x}");
});

test("every Korean text has an English one, with the same values to fill in", () => {
    const values = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const [key, text] of Object.entries(STRINGS.ko)) {
        assert.ok(key in STRINGS.en, key);
        assert.deepEqual(values(text), values(STRINGS.en[key]), key);
    }
    for (const key of Object.keys(STRINGS.en)) assert.ok(key in STRINGS.ko, `no Korean for ${key}`);
});

test("flags from country codes, nothing for anything else", () => {
    assert.equal(pure.flag("JP"), "🇯🇵");
    assert.equal(pure.flag("jp"), "");
    assert.equal(pure.flag(""), "");
    assert.equal(pure.flag(undefined), "");
});

test("names in title case, after spaces, brackets and hyphens", () => {
    assert.equal(pure.titleCase("NEW YORK"), "New York");
    assert.equal(pure.titleCase("FRANKFURT (MAIN)"), "Frankfurt (Main)");
    assert.equal(pure.titleCase("BADEN-BADEN"), "Baden-Baden");
    assert.equal(pure.titleCase(""), "");
    assert.equal(pure.titleCase(undefined), "");
});

test("country names in the language, nothing when only the code comes back", () => {
    assert.equal(pure.countryName(names("ko"), "JP"), "일본");
    assert.equal(pure.countryName(names("en"), "KR"), "South Korea");
    assert.equal(pure.countryName(names("en"), "XX"), "");
    assert.equal(pure.countryName(names("en"), undefined), "");
    assert.equal(pure.countryName(null, "JP"), "");
});

test("search by city, English or Korean country name, or code, without case or spaces", () => {
    const find = (query, lang = "ko") => cities(locations.filter((loc) => pure.matchesQuery(loc, query, localName(lang))));
    assert.deepEqual(find("tokyo"), ["TOKYO"]);
    assert.deepEqual(find("newyork"), ["NEW YORK"]);
    assert.deepEqual(find("japan"), ["TOKYO"]);
    assert.deepEqual(find("일본"), ["TOKYO"]);
    assert.deepEqual(find("대한 민국"), ["SEOUL"]);
    assert.deepEqual(find("미국"), ["NEW YORK", "SEATTLE"]);
    assert.deepEqual(find("kr"), ["SEOUL"]);
    assert.deepEqual(find("United States", "en"), ["NEW YORK", "SEATTLE"]);
    assert.deepEqual(find("   "), cities(locations));
    assert.deepEqual(find("zz"), []);
});

test("picker rows: fastest, then favorites in their order, then the rest", () => {
    const items = pure.pickerItems(locations, ["SEATTLE", "TOKYO"], "", localName("en"));
    assert.deepEqual(cities(items), [pure.FASTEST, "SEATTLE", "TOKYO", "SEOUL", "NEW YORK"]);
    assert.equal(items[1].loc, locations[3]);
    // Searching drops "fastest" and keeps favorites first.
    assert.deepEqual(cities(pure.pickerItems(locations, ["SEATTLE"], "united", localName("en"))), ["SEATTLE", "NEW YORK"]);
    // A favorite the list no longer has is still found by its city.
    assert.deepEqual(cities(pure.pickerItems(locations, ["OSLO"], "oslo", localName("en"))), ["OSLO"]);
    assert.deepEqual(cities(pure.pickerItems([], [], "", localName("en"))), [pure.FASTEST]);
});

test("favorites: toggling and moving", () => {
    assert.deepEqual(pure.toggled(["A", "B"], "C"), ["A", "B", "C"]);
    assert.deepEqual(pure.toggled(["A", "B"], "A"), ["B"]);
    assert.deepEqual(pure.moved(["A", "B", "C"], "B", -1), ["B", "A", "C"]);
    assert.deepEqual(pure.moved(["A", "B", "C"], "B", 1), ["A", "C", "B"]);
    assert.equal(pure.moved(["A", "B", "C"], "A", -1), null);
    assert.equal(pure.moved(["A", "B", "C"], "C", 1), null);
    assert.equal(pure.moved(["A", "B"], "Z", 1), null);
});

test("what the panel shows for each state", () => {
    const base = { installed: true, ready: true, license: { logged_in: true }, login: { active: false } };
    const out = { ...base, license: { logged_in: false } };
    assert.equal(pure.panelView(null), "loading");
    assert.equal(pure.panelView({ ...base, installed: false, blocked: true }), "notinstalled");
    assert.equal(pure.panelView({ ...base, blocked: true }), "blocked");
    assert.equal(pure.panelView({ ...out, ready: false }), "checking");
    // A login already running is shown even before the first check finishes.
    assert.equal(pure.panelView({ ...out, ready: false, login: { active: true } }), "login_waiting");
    assert.equal(pure.panelView(out), "login");
    assert.equal(pure.panelView({ ...out, license: undefined }), "login");
    assert.equal(pure.panelView({ ...out, login: { active: true, url: "" } }), "login_waiting");
    assert.equal(pure.panelView({ ...out, login: { active: true, url: "https://x" } }), "login_link");
    assert.equal(pure.panelView(base), "main");
    assert.equal(pure.panelView({ ...base, ready: false }), "main");
});

test("the update notice and button", () => {
    const view = (s) => pure.updateView({ verified: true, busy: "", ...s });
    assert.deepEqual(view({}), { notice: false, button: null });
    assert.deepEqual(view({ update: { available: false } }), { notice: false, button: null });
    assert.deepEqual(view({ verified: false }), { notice: false, button: "reinstall" });
    assert.deepEqual(view({ update: { available: true } }), { notice: true, button: "update" });
    assert.deepEqual(view({ update: { available: true }, verified: false }), { notice: true, button: "update" });
    assert.deepEqual(view({ update: { available: true }, busy: "updating" }), { notice: false, button: "update" });
});

test("connected only when installed and the status says so", () => {
    assert.equal(pure.isConnected(null), false);
    assert.equal(pure.isConnected({ installed: true, status: { connected: true } }), true);
    assert.equal(pure.isConnected({ installed: false, status: { connected: true } }), false);
    assert.equal(pure.isConnected({ installed: true }), false);
});
