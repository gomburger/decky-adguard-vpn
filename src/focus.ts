// Layer 5: where focus and scrolling go in the panel as it is rebuilt, and the
// echoed button presses it drops. The Steam behaviour this leans on is listed in
// steam-internals.ts.

import { ConfirmModal, Focusable, showModal } from "@decky/ui";
import { useEffect, useLayoutEffect, useState } from "react";
import { h } from "./shared";
import { findScroller, menuDocument, takeSteamFocus } from "./steam-internals";

// Steam spaces sections 24px apart; the separator line ends each section, so the
// next title sat 25px below it. 9px makes that 10px. Scoped to this panel only and
// keyed on structure rather than Steam's hashed class names.
export const PANEL_CLASS = "adguard-vpn-panel";
const PANEL_CSS = `.${PANEL_CLASS} > div:not(style) { margin-bottom: 9px !important; }`;

// Rows that bring the panel back to its top when they get focus. Steam would
// scroll only as far as the row, and when focus comes from far below it jumps
// there at once, cancelling a smooth scroll started from onFocus. With "force"
// Steam leaves the scrolling to fnScrollIntoViewHandler, so one smooth scroll
// to the top is all that runs (same as Screen Recorder 0.10.1).
export function TopGroup(...children: any[]) {
    let element: any = null;
    return h("div", { ref: (node: any) => { element = node; } }, h(Focusable, {
        "flow-children": "column",
        scrollIntoViewWhenChildFocused: "force",
        fnScrollIntoViewHandler: () => {
            findScroller(element)?.scrollTo({ top: 0, behavior: "smooth" });
            return true;
        },
    }, ...children));
}

// Decky's plugin list and this page share the Quick Access tab's scroller, so the
// page opened as far down as the list had been scrolled to reach it. Back to the
// top as it opens, unless Steam has already focused a row that would then be off
// screen. A modal over the menu makes Decky rebuild the panel when it closes; then
// the panel goes back to where it was scrolled instead (same as Hangul IME 1.2.5
// and Screen Recorder 0.10.2).
let panelTop: any = null;
const MODAL_RETURN_MS = 60000;
const modalReturn = { at: 0, scrollTop: null, opener: null };

// The button that opened a modal, found again in the rebuilt panel by this mark.
// A display: contents div adds neither a box nor a navigation node.
const OPENER_ATTR = "data-adguard-vpn-opener";

export function Opener(id: any, child: any) {
    return h("div", { [OPENER_ATTR]: id, style: { display: "contents" } }, child);
}

export function showPanelModal(element: any, opener: any) {
    const scroller = findScroller(panelTop);
    modalReturn.at = Date.now();
    modalReturn.scrollTop = scroller ? scroller.scrollTop : null;
    modalReturn.opener = opener || null;
    guardModalOpenEcho();
    showModal(element);
}

// The A that opens a modal can reach it once more as it appears and press what it
// focused first ("Fastest Location", or Remove in the confirm dialog). A within
// 150 ms of the modal appearing is dropped, caught first in the page the modal is
// drawn in. B is left alone here; the B that closes a modal is handled on the
// panel's side. Touch and the other buttons are left alone too.
let modalShownAt = 0;
export const MODAL_ECHO_MS = 150;
const MODAL_GUARD_MS = 1500;

export function markModalShown() {
    modalShownAt = Date.now();
}

function guardModalOpenEcho() {
    const page = menuDocument();
    if (!page) return;
    modalShownAt = Date.now();
    const dropEcho = (event: any) => {
        if (Date.now() - modalShownAt >= MODAL_ECHO_MS) return;
        event.stopPropagation();
        event.preventDefault();
    };
    page.addEventListener("vgp_onok", dropEcho, true);
    // Long enough for the modal to appear; the check above does the timing.
    setTimeout(() => page.removeEventListener("vgp_onok", dropEcho, true), MODAL_GUARD_MS);
}

// ConfirmModal is Steam's own; this notes when it appears and passes everything on.
export function GuardedConfirmModal(props: any) {
    useEffect(markModalShown, []);
    return h(ConfirmModal, props);
}

// The A that closes a modal reaches the menu once more as it shows again and would
// open the modal again (or press whatever Steam focused). No hand presses that soon.
let modalReturnedAt = 0;
const OPENER_ECHO_MS = 150;

export function openerEcho() {
    return Date.now() - modalReturnedAt < OPENER_ECHO_MS;
}

// Steam puts focus somewhere 1 to 4 ms after the page shows; if that is not the
// opener, it comes back to it at 20 ms (same as Hangul IME 1.2.5). TakeFocus on
// the node that already has focus changes nothing.
const FOCUS_SETTLE_MS = 20;

// Steam scrolls to a row only when focus moves to it; if focus was already back on
// it, the row could stay out of sight.
function showInPanel(element: any) {
    const target = element?.querySelector?.("button, [tabindex]") ?? element;
    const scroller = findScroller(target);
    if (!target || !scroller) return;
    const box = target.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    if (box.top >= view.top && box.bottom <= view.bottom) return;
    target.scrollIntoView({ block: "center", behavior: "auto" });
}

function focusOnceShown(findOpener: any) {
    const page = panelTop?.ownerDocument;
    if (!page) return undefined;
    let timer: any = null;
    const focusSoon = () => {
        modalReturnedAt = Date.now();
        panelShownAt = Date.now();
        timer = setTimeout(() => {
            const opener = findOpener();
            if (!opener) return;
            takeSteamFocus(opener);
            showInPanel(opener);
        }, FOCUS_SETTLE_MS);
    };
    const onShown = () => {
        if (page.visibilityState !== "visible") return;
        page.removeEventListener("visibilitychange", onShown);
        focusSoon();
    };
    if (page.visibilityState === "visible") focusSoon();
    else page.addEventListener("visibilitychange", onShown);
    return () => {
        page.removeEventListener("visibilitychange", onShown);
        clearTimeout(timer);
    };
}

function resetPanelScroll() {
    const timer = setTimeout(() => {
        const scroller = findScroller(panelTop);
        if (!scroller) return;
        const focused = panelTop.querySelector(".gpfocus");
        if (focused) {
            const scrollerTop = scroller.getBoundingClientRect().top;
            const bottomAtTop = focused.getBoundingClientRect().bottom - scrollerTop + scroller.scrollTop;
            if (bottomAtTop > scroller.clientHeight) return;
        }
        scroller.scrollTop = 0;
    }, 0);
    return () => clearTimeout(timer);
}

// B closing a modal reaches the panel once more as it shows again, and Decky took
// it as Back to the plugin list. B within 150 ms of the panel being built or shown
// is dropped (same timing as Hangul IME 1.2.5 and Screen Recorder 0.10.2). It is
// caught as Steam's vgp_oncancel DOM event on the panel's div rather than with a
// Focusable around the panel: an extra nav node makes Steam put focus back on the
// VPN switch instead of the location button after the picker closes.
let panelShownAt = 0;
const BACK_ECHO_MS = 150;
const echoGuarded = new WeakSet();

function dropEchoedBack(event: any) {
    if (Date.now() - panelShownAt >= BACK_ECHO_MS) return;
    // What a Focusable's onCancelButton does when it handles the button.
    event.stopPropagation();
    event.preventDefault();
}

// The A that opens the panel from the icon in Steam's header could reach it once more
// as it appears and press what is focused first: the VPN switch. A within 150 ms of
// that press, or of the panel being built or shown after it, is dropped.
let panelAskedAt = 0;
const PANEL_OPEN_MS = 1500;
const OK_ECHO_MS = 150;

export function markPanelAsked() {
    panelAskedAt = Date.now();
}

function dropEchoedOk(event: any) {
    const now = Date.now();
    if (now - panelAskedAt >= PANEL_OPEN_MS || now - Math.max(panelAskedAt, panelShownAt) >= OK_ECHO_MS) return;
    event.stopPropagation();
    event.preventDefault();
}

function panelRef(element: any) {
    panelTop = element;
    if (element && !echoGuarded.has(element)) {
        echoGuarded.add(element);
        element.addEventListener("vgp_oncancel", dropEchoedBack);
        // Before the row it is meant for hears it.
        element.addEventListener("vgp_onok", dropEchoedOk, true);
    }
}

export function panel(sections: any) {
    return h("div", { className: PANEL_CLASS, ref: panelRef }, h("style", null, PANEL_CSS), ...sections);
}

// The panel's part in App: opened anew, to the top; rebuilt after a modal, back to
// where it was, before it is drawn, and focus back on the button that opened it.
// Also notes when the panel is built or the menu shows again, for the echoed B.
export function usePanelReturn() {
    const [backFromModal] = useState(() => modalReturn.at > 0 && Date.now() - modalReturn.at < MODAL_RETURN_MS);
    useLayoutEffect(() => {
        const scroller = findScroller(panelTop);
        if (backFromModal && scroller && modalReturn.scrollTop !== null) scroller.scrollTop = modalReturn.scrollTop;
    }, []);
    useEffect(() => {
        if (!backFromModal) return resetPanelScroll();
        const opener = modalReturn.opener;
        modalReturn.at = 0;
        modalReturn.scrollTop = null;
        modalReturn.opener = null;
        return focusOnceShown(() => (opener ? panelTop?.querySelector(`[${OPENER_ATTR}="${opener}"]`) : null));
    }, []);

    useEffect(() => {
        panelShownAt = Date.now();
        const page = panelTop?.ownerDocument;
        if (!page) return undefined;
        const onVisibility = () => {
            if (page.visibilityState === "visible") panelShownAt = Date.now();
        };
        page.addEventListener("visibilitychange", onVisibility);
        return () => page.removeEventListener("visibilitychange", onVisibility);
    }, []);
}
