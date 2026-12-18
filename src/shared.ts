// Layer 4: what the parts of the UI draw with.

import { PanelSectionRow } from "@decky/ui";
import { createElement } from "react";
import { countryName, flag, pickLang, titleCase, translate } from "./pure";
import { steamLocale } from "./steam-internals";
import { STRINGS } from "./strings";

// Loosely typed: Steam's components take props their types do not list.
export const h: any = createElement;

export const ON_COLOR = "#67d28c";
export const OFF_COLOR = "#9aa4ae";
export const ERROR_COLOR = "#ff7a7a";
export const WARN_COLOR = "#ffc83d";
export const NOTE = { fontSize: "12px", lineHeight: "15px", color: "#b8bcbf" };
export const LIST_BUTTON = { padding: "8px 12px", minWidth: 0, width: "100%" };

// Steam's language when the plugin loads.
export const LANG = pickLang(steamLocale());

// Missing Korean strings fall back to English.
export function t(key: any, vars?: any) {
    return translate(STRINGS, LANG, key, vars);
}

export function errorText(error: any) {
    if (!error) return "";
    const message = t(`err.${error.code}`);
    // A detail that is itself an error code (why the CLI was refused) is shown as its text.
    const detail = typeof error.detail === "string" && STRINGS.en[`err.${error.detail}`] !== undefined
        ? t(`err.${error.detail}`) : error.detail;
    return detail ? `${message}: ${detail}` : message;
}

let regionNames: any = null;
try {
    regionNames = new Intl.DisplayNames([LANG], { type: "region" });
}
catch {
    /* country names stay in English */
}

export function localCountry(loc: any) {
    return countryName(regionNames, loc.iso);
}

export function Row(...children: any[]) {
    return h(PanelSectionRow, null, ...children);
}

export function Note({ children, color }: any) {
    return h("div", { style: { ...NOTE, color: color || NOTE.color, padding: "4px 0",
        // Korean wraps between words, not inside them; long links still wrap anywhere.
        wordBreak: "keep-all", overflowWrap: "anywhere" } }, children);
}

const SHIELD = "M12 2 4 5v6c0 5 3.4 9.7 8 11 4.6-1.3 8-6 8-11V5l-8-3z";
const CHECK = "M10.5 15.6l-3.2-3.2 1.4-1.4 1.8 1.8 4.8-4.8 1.4 1.4z";

// The check is a hole in the shield, not a colour of its own: the row behind shows
// through, so it stays readable when Steam inverts the focused row.
export function ShieldIcon({ on }: any) {
    return h(
        "svg",
        { width: "1em", height: "1em", viewBox: "0 0 24 24", fill: "currentColor" },
        h("path", { d: on ? SHIELD + CHECK : SHIELD, fillRule: "evenodd", opacity: on ? 1 : 0.85 }),
    );
}

export function SearchIcon() {
    return h(
        "svg",
        { width: "16", height: "16", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2.5, strokeLinecap: "round" },
        h("circle", { cx: 10.5, cy: 10.5, r: 6.5 }),
        h("path", { d: "m15.5 15.5 5 5" }),
    );
}

// Same chevron as the screen recorder plugin's fold button.
export function Chevron({ up }: any) {
    return h("svg", { viewBox: "0 0 24 24", width: 18, height: 18, style: { display: "block" } },
        h("path", { d: up ? "M6 15l6-6 6 6" : "M6 9l6 6 6-6", fill: "none", stroke: "currentColor",
            strokeWidth: 2.5, strokeLinecap: "round", strokeLinejoin: "round" }));
}

// Two lines so long names stay readable in the narrow panel:
// flag and city on top, country and ping underneath.
export function LocationText({ loc, city, mark, markColor }: any) {
    const name = loc ? titleCase(loc.city) : titleCase(city);
    const detail = loc
        ? [localCountry(loc) || titleCase(loc.country), loc.ping != null ? `${loc.ping}ms` : ""].filter(Boolean).join(" · ")
        : "";
    return h(
        "div",
        { style: { display: "flex", flexDirection: "column", alignItems: "flex-start", textAlign: "left", lineHeight: "18px", minWidth: 0 } },
        h(
            "div",
            { style: { fontSize: "15px", fontWeight: 600, whiteSpace: "normal", wordBreak: "break-word" } },
            mark ? h("span", { style: { color: markColor || ON_COLOR, marginRight: "6px" } }, mark) : null,
            loc ? `${flag(loc.iso)} ` : "",
            name,
        ),
        detail ? h("div", { style: { fontSize: "12px", color: "#b8bcbf", marginTop: "2px" } }, detail) : null,
    );
}
