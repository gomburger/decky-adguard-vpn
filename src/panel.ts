// Layer 7: the Quick Access panel.

import { ButtonItem, DialogButton, Field, Focusable, PanelSection, ToggleField } from "@decky/ui";
import { createRef, useCallback, useEffect, useRef, useState } from "react";
import {
    cancelLogin, checkUpdate, clearError, connect, disconnect, getState, installCli, listLocations, logout,
    setAutoConnect, setFavorites, setLocation, setTopBarIcon, startLogin, toggleFavorite, uninstallCli, updateCli,
} from "./backend";
import { Opener, PANEL_CLASS, TopGroup, openerEcho, panel, showPanelModal, usePanelReturn } from "./focus";
import { LocationPicker, confirmLogout, confirmUninstall } from "./picker";
import { FASTEST, moved, panelView, titleCase, updateView } from "./pure";
import { Chevron, ERROR_COLOR, LIST_BUTTON, LocationText, Note, OFF_COLOR, ON_COLOR, Row, ShieldIcon, WARN_COLOR, errorText, h, t } from "./shared";
import { GAMEPAD_DOWN, GAMEPAD_UP, findScroller, openUrl, panelBackground, stickyHeaderHeight } from "./steam-internals";
import { cachedLocations, cachedState, headerIconWorks, rememberLocations, rememberState } from "./watch";

const POLL_MS = 2000;
const FAST_POLL_MS = 500;

// Rows of "1"/"0" from the backend's QR encoder, drawn as one SVG path.
// Dark on white with a 4-module quiet zone so phone cameras read it reliably.
function QrCode({ rows }: any) {
    const n = rows.length;
    const quiet = 4;
    let d = "";
    rows.forEach((row: any, y: any) => {
        let x = 0;
        while (x < n) {
            if (row[x] !== "1") {
                x++;
                continue;
            }
            const start = x;
            while (x < n && row[x] === "1") x++;
            d += `M${start + quiet} ${y + quiet}h${x - start}v1h${start - x}z`;
        }
    });
    const full = n + quiet * 2;
    return h(
        "div",
        { style: { display: "flex", justifyContent: "center", padding: "6px 0" } },
        h(
            "svg",
            {
                viewBox: `0 0 ${full} ${full}`,
                width: 180,
                height: 180,
                shapeRendering: "crispEdges",
                style: { background: "#fff", borderRadius: "6px" },
            },
            h("path", { d, fill: "#000" }),
        ),
    );
}

// Measured on the Deck: Steam's row separators sit 9px under the button.
const SECTION_DIVIDER = { height: "1px", background: "rgba(255, 255, 255, 0.1)", marginTop: "7px" };

const GRAB_COLOR = "#1a9fff";
const GRABBED = { boxShadow: `0 0 0 2px ${GRAB_COLOR}` };

function StatusLine({ connected, text }: any) {
    return h(
        "div",
        { style: { display: "flex", alignItems: "center", gap: "8px", fontSize: "15px", padding: "4px 0", color: connected ? ON_COLOR : OFF_COLOR } },
        h(ShieldIcon, { on: connected }),
        h("span", null, text),
    );
}

export function App() {
    const [s, setS] = useState(cachedState());
    const [locations, setLocationsRaw] = useState(cachedLocations());
    const [pending, setPending] = useState(false);
    const alive = useRef(true);

    const setLocations = useCallback((list: any) => {
        rememberLocations(list);
        setLocationsRaw(list);
    }, []);

    const apply = useCallback((next: any) => {
        if (!next) return;
        rememberState(next);
        if (alive.current) setS(next);
    }, []);

    const run = useCallback(async (fn: any) => {
        setPending(true);
        try {
            apply(await fn());
        }
        catch (e) {
            console.error("[AdGuard VPN]", e);
        }
        finally {
            if (alive.current) setPending(false);
        }
    }, [apply]);

    useEffect(() => {
        alive.current = true;
        let timer: any;
        const tick = async () => {
            let next = null;
            try {
                next = await getState();
                apply(next);
            }
            catch (e) {
                console.error("[AdGuard VPN]", e);
            }
            // Until the first background check lands, look again sooner.
            const delay = next && next.installed && !next.ready ? FAST_POLL_MS : POLL_MS;
            if (alive.current) timer = setTimeout(tick, delay);
        };
        tick();
        return () => {
            alive.current = false;
            clearTimeout(timer);
        };
    }, [apply]);

    const loggedIn = s?.license?.logged_in;
    useEffect(() => {
        if (!loggedIn) return;
        listLocations(false).then((list: any) => list && list.length && setLocations(list)).catch(() => {});
    }, [loggedIn, setLocations]);

    // Reordering favorites: X starts it on the focused row, ↑↓ move that row, X or A
    // saves and B cancels. `order` holds the unsaved order while it runs.
    const [order, setOrder] = useState<any>(null);
    const [grabbed, setGrabbed] = useState<any>(null);
    const navRefs = useRef<any>({});
    const refocus = useRef<any>(null);
    const navRef = (city: any) => navRefs.current[city] || (navRefs.current[city] = createRef());
    useEffect(() => {
        // Moving a row moves its button in the DOM, which drops gamepad focus; put it back.
        const city = refocus.current;
        if (!city) return;
        refocus.current = null;
        try {
            navRefs.current[city]?.current?.TakeFocus(true);
        }
        catch (e) {
            console.error("[AdGuard VPN]", e);
        }
    });

    // Back to the top, or after a modal to where it was (focus.ts).
    usePanelReturn();

    // While connected, the status line stays at the top once its row scrolls away.
    // A sticky row would only stick inside its own row, so a zero-height sticky
    // holder at the start of the panel shows a copy instead.
    const statusRef = useRef<any>(null);
    const [pin, setPin] = useState<any>(null); // { background, top, left, right } while shown, else null
    const pinWanted = !!(s && s.status && s.status.connected);
    useEffect(() => {
        const row = statusRef.current;
        const scroller = pinWanted && row ? findScroller(row) : null;
        if (!scroller) {
            setPin(null);
            return undefined;
        }
        const background = panelBackground(scroller);
        const panelEl = row.closest(`.${PANEL_CLASS}`) || scroller;
        const update = () => {
            const rowBox = row.getBoundingClientRect();
            const scrollerBox = scroller.getBoundingClientRect();
            // Sit under the page's own sticky title ("← AdGuard VPN"), whose shadow
            // would otherwise fade the rows just below the copy.
            const top = stickyHeaderHeight(scroller, panelEl);
            if (rowBox.bottom > scrollerBox.top + top + 1) {
                setPin(null);
                return;
            }
            // Indent the copy like the rows so the icon and the line sit where theirs do.
            const panelBox = panelEl.getBoundingClientRect();
            const left = Math.round(rowBox.left - panelBox.left);
            const right = Math.round(panelBox.right - rowBox.right);
            setPin((old: any) => (old && old.top === top && old.left === left && old.right === right ? old : { background, top, left, right }));
        };
        update();
        scroller.addEventListener("scroll", update, { passive: true });
        return () => scroller.removeEventListener("scroll", update);
    }, [pinWanted]);

    const view = panelView(s);
    if (view === "loading") {
        return h(PanelSection, null, Row(h(Note, null, t("loading"))));
    }

    const busy = pending || !!s.busy;
    const sections = [];

    if (s.error) {
        sections.push(h(
            PanelSection,
            { key: "error" },
            Row(h(Note, { color: ERROR_COLOR }, errorText(s.error))),
            Row(h(ButtonItem, { layout: "below", onClick: () => run(clearError) }, t("close"))),
        ));
    }

    if (view === "notinstalled") {
        sections.push(h(
            PanelSection,
            { key: "install", title: t("install.title") },
            Row(h(Note, null, t("install.body"))),
            Row(h(ButtonItem, { layout: "below", disabled: busy, onClick: () => { if (!openerEcho()) run(installCli); } },
                s.busy ? t(`busy.${s.busy}`) : t("install.button"))),
        ));
        return panel(sections);
    }

    if (view === "blocked") {
        // The backend refused to run the CLI: login and VPN state are unknown, so offer only the fix.
        sections.push(h(
            PanelSection,
            { key: "blocked", title: "AdGuard VPN CLI" },
            Row(h(Note, null, t("signature.none"))),
            Row(h(ButtonItem, { layout: "below", disabled: busy, onClick: () => run(updateCli) },
                s.busy ? t(`busy.${s.busy}`) : t("update.reinstall"))),
            Row(Opener("uninstall", h(ButtonItem, {
                layout: "below",
                disabled: busy,
                onClick: () => confirmUninstall(() => run(uninstallCli)),
            }, t("uninstall.button")))),
        ));
        return panel(sections);
    }

    if (s.unknown_output?.length) {
        // The backend kept the last state because the CLI's output was in no known form.
        sections.push(h(PanelSection, { key: "unknown-output" }, Row(h(Note, { color: WARN_COLOR }, t("output.unknown")))));
    }

    if (view === "checking") {
        // First check since Decky started has not finished; don't flash the login screen.
        sections.push(h(PanelSection, { key: "checking" }, Row(h(Note, null, t("checking")))));
        return panel(sections);
    }

    if (view !== "main") {
        const login = s.login || {};
        const rows = [];
        if (view === "login") {
            rows.push(Row(h(Note, null, t("login.required"))));
            rows.push(Row(h(ButtonItem, { layout: "below", disabled: busy, onClick: () => { if (!openerEcho()) run(startLogin); } }, t("login.button"))));
        }
        else if (view === "login_waiting") {
            rows.push(Row(h(Note, null, t("login.waiting"))));
            if (login.output) rows.push(Row(h(Note, null, login.output.split("\n").slice(-3).join("\n"))));
            rows.push(Row(h(ButtonItem, { layout: "below", onClick: () => run(cancelLogin) }, t("cancel"))));
        }
        else {
            rows.push(Row(h(Note, null, t("login.instructions"))));
            if (login.qr && login.qr.length) rows.push(Row(h(QrCode, { rows: login.qr })));
            if (login.code) {
                rows.push(Row(h("div", {
                    style: { fontSize: "22px", fontWeight: "bold", letterSpacing: "2px", textAlign: "center", padding: "6px 0" },
                }, login.code)));
            }
            rows.push(Row(h(ButtonItem, { layout: "below", onClick: () => openUrl(login.url) }, t("login.open"))));
            rows.push(Row(h(Note, null, login.url)));
            rows.push(Row(h(ButtonItem, { layout: "below", onClick: () => run(cancelLogin) }, t("cancel"))));
        }
        sections.push(h(PanelSection, { key: "login", title: t("login.title") }, ...rows));
        if (view === "login") {
            sections.push(h(
                PanelSection,
                { key: "uninstall", title: "AdGuard VPN CLI" },
                Row(Opener("uninstall", h(ButtonItem, {
                    layout: "below",
                    disabled: busy,
                    onClick: () => confirmUninstall(() => run(uninstallCli)),
                }, t("uninstall.button")))),
            ));
        }
        return panel(sections);
    }

    const connected = s.status.connected;
    const statusText = s.busy
        ? t(`busy.${s.busy}`) + "…"
        : connected
            ? t("status.connected", { location: titleCase(s.status.location) })
            : t("status.disconnected");

    const favorites = s.prefs.favorites || [];
    const isFavorite = (city: any) => favorites.includes(city);
    const findLocation = (city: any) => locations.find((loc: any) => loc.city === city);
    const selected = s.prefs.location || FASTEST;
    const connectedCity = connected ? (s.status.location || "").toLowerCase() : "";

    // Picking a location only remembers it, unless the VPN is on: then it switches over.
    const chooseLocation = (city: any) => {
        if (city === selected && (!connected || connectedCity === city.toLowerCase())) return;
        run(() => (connected ? connect(city) : setLocation(city)));
    };

    // A span, not a div: the panel's spacing rule applies to its divs.
    sections.unshift(h("span", { key: "pin", style: { display: "block", position: "sticky", top: pin ? pin.top : 0, height: 0, zIndex: 20 } },
        connected && pin ? h("div", {
            // The background spans the panel to hide what scrolls under it; the line
            // below matches Steam's row separators, with a little room under it.
            style: { position: "absolute", top: 0, left: 0, right: 0, background: pin.background, padding: `6px ${pin.right}px 6px ${pin.left}px` },
        }, h("div", { style: { paddingBottom: "4px", borderBottom: "1px solid rgba(255, 255, 255, 0.1)" } },
            h(StatusLine, { connected, text: statusText }))) : null));

    sections.push(h(
        PanelSection,
        { key: "vpn", title: "VPN" },
        Row(h("div", { ref: statusRef }, h(StatusLine, { connected, text: statusText }))),
        // Focusing the switch brings the panel back to its top, status line included.
        Row(TopGroup(h(ToggleField, {
            label: t("vpn.toggle"),
            checked: connected,
            disabled: busy,
            onChange: (on: any) => run(() => (on ? connect(null) : disconnect())),
        }))),
        // The label sits above so the button can use the panel's full width.
        Row(h(Field, {
            label: t("location"),
            childrenLayout: "below",
            childrenContainerWidth: "max",
        },
            Opener("location", h(DialogButton, {
                style: { ...LIST_BUTTON, display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" },
                disabled: busy,
                onClick: () => {
                    if (openerEcho()) return;
                    showPanelModal(h(LocationPicker, {
                        locations,
                        favorites,
                        selected,
                        onPick: chooseLocation,
                        onToggleFavorite: (city: any) => run(() => toggleFavorite(city)),
                    }), "location");
                },
            },
                // Same two lines as the favorites, so long country names stay readable.
                selected === FASTEST
                    ? h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 } }, t("fastest"))
                    : h(LocationText, { loc: findLocation(selected), city: selected }),
                h("span", { style: { flexShrink: 0, opacity: 0.7, display: "flex", alignItems: "center", gap: "4px" } },
                    "🔍", h(Chevron, null)))))),
        selected !== FASTEST && !isFavorite(selected)
            ? Row(h(ButtonItem, {
                layout: "below",
                onClick: () => run(() => toggleFavorite(selected)),
            }, t("favorite.add")))
            : null,
        Row(h(ButtonItem, {
            layout: "below",
            disabled: busy,
            onClick: () => listLocations(true).then((list: any) => list && list.length && setLocations(list)).catch(() => {}),
        }, t("locations.refresh"))),
    ));

    const reordering = order !== null;
    const startReorder = (city: any) => {
        refocus.current = city;
        setOrder([...favorites]);
        setGrabbed(city);
    };
    const stopReorder = () => {
        refocus.current = grabbed;
        setOrder(null);
        setGrabbed(null);
    };
    const saveOrder = () => {
        const next = order;
        stopReorder();
        // Show the new order right away instead of flashing the old one until the save returns.
        apply({ ...s, prefs: { ...s.prefs, favorites: next } });
        run(() => setFavorites(next));
    };
    const moveGrabbed = (step: any) => {
        const next = moved(order, grabbed, step);
        if (!next) return;
        refocus.current = grabbed;
        setOrder(next);
    };

    if (favorites.length) {
        const shown = reordering ? order.filter((city: any) => favorites.includes(city)) : favorites;
        sections.push(h(
            PanelSection,
            { key: "favorites", title: t("favorites") },
            reordering ? Row(h(Note, null, t("reorder.hint"))) : null,
            ...shown.map((city: any) => {
                const here = connectedCity && connectedCity === city.toLowerCase();
                const isGrabbed = reordering && city === grabbed;
                const mark = isGrabbed ? "↕" : here ? "●" : (!connected && city === selected ? "✓" : "");
                return Row(h(
                    Focusable,
                    {
                        key: city,
                        "flow-children": "horizontal",
                        style: { display: "flex", gap: "6px", padding: "2px 0", alignItems: "stretch" },
                        onSecondaryButton: () => (reordering ? saveOrder() : startReorder(city)),
                        onSecondaryActionDescription: reordering ? t("reorder.save") : t("reorder.start"),
                        onCancelButton: reordering ? stopReorder : undefined,
                        onCancelActionDescription: reordering ? t("cancel") : undefined,
                        // While reordering the cursor stays on the grabbed row; ↑↓ move the row instead.
                        onGamepadDirection: reordering
                            ? (e: any) => {
                                const button = e?.detail?.button;
                                if (button === GAMEPAD_UP) moveGrabbed(-1);
                                else if (button === GAMEPAD_DOWN) moveGrabbed(1);
                                return true;
                            }
                            : undefined,
                    },
                    h(DialogButton, {
                        navRef: navRef(city),
                        style: { ...LIST_BUTTON, flex: 1, width: "auto", ...(isGrabbed ? GRABBED : null) },
                        disabled: reordering ? false : busy || here,
                        onOKActionDescription: reordering ? t("reorder.save") : undefined,
                        onClick: () => (reordering ? saveOrder() : chooseLocation(city)),
                    }, h(LocationText, { loc: findLocation(city), city, mark, markColor: isGrabbed ? GRAB_COLOR : undefined })),
                    h(DialogButton, {
                        style: { width: "44px", minWidth: "44px", padding: 0, opacity: reordering ? 0.35 : undefined },
                        disabled: busy,
                        onClick: () => (reordering ? saveOrder() : run(() => toggleFavorite(city))),
                    }, "✕"),
                ));
            }),
            // Steam's own rows end with a separator 9px under the button and the next
            // title follows 25px later; this matches it (the row above adds 2px padding).
            h("div", { key: "divider", style: SECTION_DIVIDER }),
        ));
    }

    sections.push(h(
        PanelSection,
        { key: "settings", title: t("settings") },
        Row(h(ToggleField, {
            label: t("auto.label"),
            description: t("auto.description"),
            checked: !!s.prefs.auto_connect,
            onChange: (on: any) => run(() => setAutoConnect(on)),
        })),
        headerIconWorks() ? Row(h(ToggleField, {
            label: t("topbar.label"),
            description: t("topbar.description"),
            checked: !!s.prefs.top_bar_icon,
            onChange: (on: any) => run(() => setTopBarIcon(on)),
        })) : null,
    ));

    const lic = s.license;
    sections.push(h(
        PanelSection,
        { key: "account", title: t("account") },
        Row(h(Field, { label: lic.email || t("account.logged_in"), description: [lic.tier, lic.valid_until && `~${lic.valid_until}`].filter(Boolean).join(" · ") || undefined })),
        Row(Opener("logout", h(ButtonItem, { layout: "below", disabled: busy, onClick: () => confirmLogout(() => run(logout)) }, t("logout")))),
    ));

    const upd = s.update || {};
    const updates = updateView(s);
    // The update button lives at the bottom; say so at the top where it is seen.
    if (updates.notice) {
        sections.unshift(h(
            PanelSection,
            { key: "update-notice" },
            Row(h(Note, { color: ON_COLOR }, t("update.notice", { latest: upd.latest || t("update.latest") }))),
        ));
    }
    const updateNote = !upd.checked
        ? t("version.installed", { version: s.version || t("version.unknown") })
        : upd.available
            ? t("version.new", { latest: upd.latest, version: s.version || t("version.unknown") })
            : t("version.latest", { version: s.version || upd.latest });
    sections.push(h(
        PanelSection,
        { key: "update", title: "AdGuard VPN CLI" },
        Row(h(Note, { color: upd.available ? ON_COLOR : undefined }, updateNote)),
        Row(h(Note, null, s.verified
            ? t("signature.ok")
            : t("signature.none"))),
        updates.button
            ? Row(h(ButtonItem, { layout: "below", disabled: busy, onClick: () => run(updateCli) },
                (updates.button === "update" ? t("update.to", { version: upd.latest || t("update.latest") }) : t("update.reinstall"))
                + (connected ? t("update.reconnect") : "")))
            : null,
        Row(h(ButtonItem, { layout: "below", disabled: busy, onClick: () => run(checkUpdate) }, t("update.check"))),
        Row(Opener("uninstall", h(ButtonItem, {
            layout: "below",
            disabled: busy,
            onClick: () => confirmUninstall(() => {
                setLocations([]);
                run(uninstallCli);
            }),
        }, t("uninstall.button")))),
    ));

    return panel(sections);
}
