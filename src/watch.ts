// Layer 6: the last state from the backend, kept between panel opens, the icon in
// Decky's plugin list that shows it, and the toast when the VPN drops.

import { toaster } from "@decky/api";
import { useEffect, useState } from "react";
import { eventsHeard, getState, listenState } from "./backend";
import { isConnected } from "./pure";
import { ON_COLOR, ShieldIcon, h, t } from "./shared";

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

// A new state from the backend, answered or told: kept, the list icon told, and a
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
    notifyListIcon(next);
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

// The icon in Decky's plugin list turns green while the VPN is connected. Each
// time the list appears it asks for the state (catching auto-connect at startup
// or a drop while the panel was closed), and the panel tells it right away when
// the state changes. get_state answers with what the backend last knew and then
// checks again in the background; a change it finds comes as an event, and
// without events the icon asks once more after that check.
const LIST_ICON_RECHECK_MS = 2500;
const listIconListeners = new Set<any>();

function notifyListIcon(state: any) {
    const connected = isConnected(state);
    listIconListeners.forEach((listener) => listener(connected));
}

export function PluginListIcon() {
    const [connected, setConnected] = useState(isConnected(lastState));
    useEffect(() => {
        listIconListeners.add(setConnected);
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
        return () => {
            clearTimeout(recheck);
            listIconListeners.delete(setConnected);
        };
    }, []);
    return h("span", { style: { display: "flex", color: connected ? ON_COLOR : undefined } }, h(ShieldIcon, { on: true }));
}
