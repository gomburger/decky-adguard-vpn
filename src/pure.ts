// Layer 1: calculations with no Steam, Decky or React in them. Tested by
// tests/js/pure.test.mjs, which runs this file as it is.

// The location the backend takes as "fastest".
export const FASTEST = "";

// Korean for a Korean locale, English for every other one.
export function pickLang(locale: unknown): string {
    return String(locale).toLowerCase().startsWith("ko") ? "ko" : "en";
}

// The text in the given language, else in English, else the key itself, with
// {name} filled in from vars where vars has it.
export function translate(strings: Record<string, Record<string, string>>, lang: string, key: any, vars?: any): string {
    const text = strings[lang]?.[key] ?? strings.en[key] ?? key;
    return text.replace(/\{(\w+)\}/g, (match: any, name: any) => (vars && name in vars ? vars[name] : match));
}

export function flag(iso: any) {
    if (!/^[A-Z]{2}$/.test(iso || "")) return "";
    return String.fromCodePoint(...[...iso].map((c) => 0x1f1a5 + c.charCodeAt(0)));
}

export function titleCase(text: any) {
    return (text || "").toLowerCase().replace(/(^|[\s(-])(\p{L})/gu, (m: any, a: any, b: any) => a + b.toUpperCase());
}

// The country's name from an Intl.DisplayNames, or "" when it has none but the code.
export function countryName(names: any, iso: any) {
    try {
        const name = names?.of(iso);
        return name && name !== iso ? name : "";
    }
    catch {
        return "";
    }
}

// Matches city, English or localized country name, or ISO code, ignoring case and spaces.
export function matchesQuery(loc: any, query: any, localName: (loc: any) => string) {
    const q = query.toLowerCase().replace(/\s+/g, "");
    if (!q) return true;
    return [loc.city, loc.country, loc.iso, localName(loc)]
        .some((text) => (text || "").toLowerCase().replace(/\s+/g, "").includes(q));
}

// The location picker's rows: "fastest" first unless searching, then the favorites in
// their own order, then every other location in the backend's order.
export function pickerItems(locations: any[], favorites: any[], query: any, localName: (loc: any) => string) {
    const searching = query.trim() !== "";
    const byCity = (city: any) => locations.find((loc: any) => loc.city === city);
    const items: any[] = [];
    if (!searching) items.push({ city: FASTEST });
    favorites
        .filter((city: any) => matchesQuery(byCity(city) || { city }, query, localName))
        .forEach((city: any) => items.push({ city, loc: byCity(city) }));
    locations
        .filter((loc: any) => !favorites.includes(loc.city) && matchesQuery(loc, query, localName))
        .forEach((loc: any) => items.push({ city: loc.city, loc }));
    return items;
}

// The list with the city added at the end, or taken out if it was there.
export function toggled(list: any[], city: any) {
    return list.includes(city) ? list.filter((c: any) => c !== city) : [...list, city];
}

// The order with the item moved one place up (-1) or down (1), or null where it cannot go.
export function moved(order: any[], item: any, step: number) {
    const i = order.indexOf(item);
    const j = i + step;
    if (i < 0 || j < 0 || j >= order.length) return null;
    const next = [...order];
    [next[i], next[j]] = [next[j], next[i]];
    return next;
}

// What the panel shows for a state from the backend, before the error line that any
// of them may carry:
// loading        nothing from the backend yet
// notinstalled   the CLI is not installed
// blocked        the backend refused to run the CLI
// checking       the first check since Decky started has not finished
// login          logged out
// login_waiting  login started, no link yet
// login_link     login link and code shown
// main           logged in: VPN, favorites, settings, account, CLI
export function panelView(s: any) {
    if (!s) return "loading";
    if (!s.installed) return "notinstalled";
    if (s.blocked) return "blocked";
    const loggedIn = s.license?.logged_in;
    if (!loggedIn && !s.ready && !s.login?.active) return "checking";
    if (!loggedIn) {
        const login = s.login || {};
        if (!login.active) return "login";
        if (!login.url) return "login_waiting";
        return "login_link";
    }
    return "main";
}

// The update notice at the top, and the button in the CLI section: "update" to a new
// version, "reinstall" when the installed one is not verified, else none.
export function updateView(s: any) {
    const upd = s.update || {};
    return {
        notice: !!upd.available && s.busy !== "updating",
        button: upd.available ? "update" : !s.verified ? "reinstall" : null,
    };
}

export function isConnected(state: any) {
    return !!(state && state.installed && state.status && state.status.connected);
}
