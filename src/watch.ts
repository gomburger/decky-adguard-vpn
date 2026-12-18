// Layer 6: the last state from the backend, kept between panel opens, the icons in
// Steam's header and Decky's plugin list that show it, and the toast when the VPN drops.

import { toaster } from "@decky/api";
import { Focusable } from "@decky/ui";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { eventsHeard, getState, listenState } from "./backend";
import { markPanelAsked } from "./focus";
import { isConnected } from "./pure";
import { ON_COLOR, ShieldIcon, h, t } from "./shared";
import { openPluginPanel, takeSteamFocus } from "./steam-internals";

// Kept between panel opens so the panel can draw immediately instead of
// waiting for the backend's first answer.
let lastState: any = null;
let lastLocations: any = [];

export function cachedState() {
    return lastState;
}

export function cachedLocations() {
    return lastLocations;
}

export function rememberLocations(list: any) {
    lastLocations = list;
}

// The newest state seen (its seq): an answer that comes after a newer event must
// not undo it. Drops the backend counted, as last seen; null until the first state,
// which only sets what counts as new.
let lastSeq = 0;
let seenDrops: number | null = null;
// The backend's run the drops were counted in: a new one counts from 0 again.
let seenBoot: string | null = null;
// Whether the backend, as it last said, sends state events.
let backendSends = false;

// A new state from the backend, answered or told: kept, the icons told, and a
// toast for each drop the backend counted since the last one seen.
export function rememberState(next: any) {
    if (next && next.seq < lastSeq) return;
    if (next) {
        lastSeq = next.seq ?? lastSeq;
        if (typeof next.drops === "number") {
            const restarted = seenBoot !== null && next.boot !== undefined && next.boot !== seenBoot;
            const before = restarted ? 0 : seenDrops;
            if (before !== null && next.drops > before) toaster?.toast?.({ title: "AdGuard VPN", body: t("toast.dropped") });
            seenDrops = next.drops;
        }
        if (typeof next.boot === "string") seenBoot = next.boot;
        if (typeof next.events === "boolean") backendSends = next.events;
    }
    lastState = next;
    notifyIcons();
    setFallback();
}

// The backend watches the connection itself and tells of a drop with an event, also
// while the panel is closed. Without events (an older Decky, or a backend that does
// not send them) the state is asked for while connected instead.
const FALLBACK_MS = 15000;
let watching = false;
let unlisten: (() => void) | null = null;
let fallback: any = null;

const askState = () => getState().then(rememberState).catch((e: any) => console.error("[AdGuard VPN]", e));

// An event carries only the connection and the drop count (no account, no login):
// it updates those in the last state, which keeps the rest. With nothing kept yet,
// the whole state is asked for too.
function stateTold(told: any) {
    const hadState = !!lastState;
    rememberState({ ...(lastState || {}), ...told });
    if (!hadState) askState();
}

function setFallback() {
    const needed = watching && !(eventsHeard() && backendSends) && isConnected(lastState);
    if (needed && !fallback) fallback = setInterval(askState, FALLBACK_MS);
    else if (!needed && fallback) {
        clearInterval(fallback);
        fallback = null;
    }
}

// From the plugin's load until it is unloaded.
export function startWatching() {
    watching = true;
    unlisten = listenState(stateTold);
    askState();
}

export function stopWatching() {
    watching = false;
    unlisten?.();
    unlisten = null;
    setFallback();
}

// Where the connection shows with the panel closed: the icon in Steam's header, or,
// with that turned off or not possible (addHeaderIcon), the colour of the icon in
// Decky's plugin list. Both are told right away when the state changes.
const iconListeners = new Set<() => void>();
let headerWorks = false;

function notifyIcons() {
    iconListeners.forEach((listener) => listener());
}

export function setHeaderWorks(works: boolean) {
    headerWorks = works;
    notifyIcons();
}

export function headerIconWorks() {
    return headerWorks;
}

const shownInHeader = () => headerWorks && lastState?.prefs?.top_bar_icon === true;
const inHeader = () => isConnected(lastState) && shownInHeader();
const inList = () => isConnected(lastState) && !shownInHeader();

function useIcon(shown: () => boolean) {
    const [on, setOn] = useState(shown());
    useEffect(() => {
        const listener = () => setOn(shown());
        iconListeners.add(listener);
        listener();  // what changed since it was drawn
        return () => { iconListeners.delete(listener); };
    }, []);
    return on;
}

// As Steam's own icons there: focused it turns white, and pressed it opens the panel.
const HEADER_ICON_STYLE = `
.adguard-vpn-header-icon { width: 40px; height: 40px; display: flex; align-items: center; justify-content: center; cursor: pointer; font-size: 18px; color: ${ON_COLOR}; }
.adguard-vpn-header-icon:hover { background: #ffffff4d; }
.adguard-vpn-header-icon.gpfocus { background: #fff; }`;

function HeaderButton({ name }: any) {
    const element = useRef<any>(null);
    useLayoutEffect(() => () => {
        // Gone while focused, as after a drop: the battery next to it takes the focus,
        // which would else be nowhere.
        const next = element.current?.classList.contains("gpfocus") && element.current.nextElementSibling;
        if (next) setTimeout(() => takeSteamFocus(next));
    }, []);
    return h(Focusable, {
        ref: element,
        className: "adguard-vpn-header-icon",
        noFocusRing: true,
        role: "button",
        "aria-label": t("topbar.open"),
        onOKActionDescription: t("topbar.open"),
        onActivate: () => {
            markPanelAsked();
            openPluginPanel(name);
        },
    }, h("style", null, HEADER_ICON_STYLE), h(ShieldIcon, { on: true }));
}

export function HeaderIcon({ name }: any) {
    return useIcon(inHeader) ? h(HeaderButton, { name }) : null;
}

// Each time the list appears its icon asks for the state (catching auto-connect at
// startup or a drop while the panel was closed). get_state answers with what the
// backend last knew and then checks again in the background; a change it finds comes
// as an event, and without events the icon asks once more after that check.
const LIST_ICON_RECHECK_MS = 2500;

export function PluginListIcon() {
    const green = useIcon(inList);
    useEffect(() => {
        const check = () => getState()
            .then((next: any) => {
                if (!next) return;
                rememberState(next);
            })
            .catch((e: any) => console.error("[AdGuard VPN]", e));
        check();
        const recheck = setTimeout(() => {
            if (!(eventsHeard() && backendSends)) check();
        }, LIST_ICON_RECHECK_MS);
        return () => clearTimeout(recheck);
    }, []);
    return h("span", { style: { display: "flex", color: green ? ON_COLOR : undefined } }, h(ShieldIcon, { on: true }));
}
