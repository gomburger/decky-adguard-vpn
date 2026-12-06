// Layer 3: where the plugin reaches into Steam beyond Decky's public API, and what
// happens when a Steam update breaks each: the place to look first after one.
// Functions named without a module are here. None of these breaks the VPN itself;
// they move focus, scrolling and language back to Steam's defaults.
//
// Steam's globals
// - LocalizationManager.m_rgLocalesToUse (steamLocale): the browser's language, else
//   English, so a Korean Steam may show the panel in English.
// - Navigation.CloseSideMenus, NavigateToExternalWeb (openUrl): "Open in Browser" on
//   the login screen does nothing; the QR code and the link shown under it still work.
//
// Steam's focus and React internals
// - The __reactFiber$ key down to a navigation node's TakeFocus (takeSteamFocus, used
//   by focus.ts after a modal closes): a plain browser focus instead, so the
//   highlight comes back to the button that opened the modal, but the next d-pad
//   press may start from where Steam put focus (the VPN switch).
// - DialogButton's navRef and TakeFocus(true) (panel.ts, reordering favorites): the
//   row being moved loses focus after each step.
// - Focusable's scrollIntoViewWhenChildFocused "force" with fnScrollIntoViewHandler
//   (focus.ts TopGroup): focusing the VPN switch scrolls only as far as the row, or
//   jumps there, instead of one smooth scroll to the top.
// - Steam's EGamepadButton codes 9 and 10 for the d-pad (GAMEPAD_UP, GAMEPAD_DOWN,
//   panel.ts): ↑↓ do not move the row while reordering favorites; X/A and B still
//   save and cancel.
// - The .gpfocus class on the focused row (focus.ts resetPanelScroll): the panel
//   opens at its top even when Steam has focused a row lower down.
//
// Steam's button events
// - vgp_onok on findSP()'s document (menuDocument, focus.ts guardModalOpenEcho): the
//   A that opened a modal may press its first button too ("Fastest Location", or
//   Remove in a confirm dialog). The picker's own 150 ms check still stops a pick.
// - vgp_oncancel on the panel's div (focus.ts panelRef): the B that closes a modal may
//   take Decky back to its plugin list.
// - ModalRoot closes itself on B whatever onCancel does: nothing here relies on
//   onCancel to keep a modal open.
//
// Steam's DOM
// - The Quick Access scroller, the first ancestor that scrolls (findScroller): the
//   panel opens where Decky's plugin list was scrolled to, or after a modal at its
//   top, instead of where it was; and the connected line is not pinned.
// - The sticky title over the scroller and the first solid background behind the
//   panel (stickyHeaderHeight, panelBackground, panel.ts): the pinned connected line
//   sits under the title's shadow or over a different colour.
// - Decky building the panel anew after a modal closes (focus.ts usePanelReturn): the
//   scroll position and the opener are put back on the next build instead.
// - .DialogContent and the padding around it (picker.ts): the location picker keeps
//   Steam's 660 px width and less room for the list.

import { Navigation, findSP } from "@decky/ui";

// Steam's EGamepadButton codes for the d-pad.
export const GAMEPAD_UP = 9;
export const GAMEPAD_DOWN = 10;

export function steamLocale() {
    return window.LocalizationManager?.m_rgLocalesToUse?.[0] || navigator.language || "en";
}

export function openUrl(url: any) {
    Navigation.CloseSideMenus();
    Navigation.NavigateToExternalWeb(url);
}

// The document Steam draws its menus and modals in, or null.
export function menuDocument() {
    try {
        return findSP?.()?.document || null;
    }
    catch {
        return null;
    }
}

// Give focus the way the controller would, through the navigation node Steam keeps
// for the element: a browser focus moves the highlight, but not where up/down start.
export function takeSteamFocus(element: any) {
    const target = element?.querySelector?.("button, [tabindex]") ?? element;
    if (!target) return;
    const fiberKey = Object.keys(target).find((key) => key.startsWith("__reactFiber$"));
    for (let fiber = fiberKey ? target[fiberKey] : null, level = 0; fiber && level < 30; fiber = fiber.return, level++) {
        for (let hook = fiber.memoizedState; hook && typeof hook === "object"; hook = hook.next) {
            const node = hook.memoizedState?.current;
            if (node && typeof node.TakeFocus === "function") {
                node.TakeFocus();
                return;
            }
        }
    }
    target.focus?.();
}

export function findScroller(element: any) {
    const view = element?.ownerDocument?.defaultView;
    if (!view) return null;
    for (let el = element.parentElement; el; el = el.parentElement) {
        if (/(auto|scroll)/.test(view.getComputedStyle(el).overflowY)) return el;
    }
    return null;
}

// The first solid background behind the panel, for the pinned status line.
export function panelBackground(element: any) {
    const view = element?.ownerDocument?.defaultView;
    for (let el = element; el && view; el = el.parentElement) {
        const color = view.getComputedStyle(el).backgroundColor;
        if (color && color !== "transparent" && !/rgba\(.*,\s*0\)$/.test(color)) return color;
    }
    return "#0e141b";
}

// Height of the sticky title Steam keeps at the top of the Quick Access page,
// found as the sticky element (outside the panel) under the scroller's top edge.
export function stickyHeaderHeight(scroller: any, panelEl: any) {
    const doc = scroller.ownerDocument;
    const view = doc.defaultView;
    const box = scroller.getBoundingClientRect();
    for (const el of doc.elementsFromPoint(box.left + box.width / 2, box.top + 2)) {
        if (panelEl.contains(el) || !scroller.contains(el)) continue;
        if (view.getComputedStyle(el).position === "sticky") return Math.max(0, Math.round(el.getBoundingClientRect().bottom - box.top));
    }
    return 0;
}
