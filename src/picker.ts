// Layer 6: the location picker and the confirm dialogs, each a modal over the menu.

import { DialogButton, Focusable, ModalRoot, TextField } from "@decky/ui";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { GuardedConfirmModal, MODAL_ECHO_MS, markModalShown, openerEcho, showPanelModal } from "./focus";
import { FASTEST, pickerItems, toggled } from "./pure";
import { LIST_BUTTON, LocationText, Note, ON_COLOR, SearchIcon, h, localCountry, t } from "./shared";

const PICKER_LIST = "adguard-vpn-picker-list";
const PICKER_WIDTH = "480px";

// The location picker: search box on top, list underneath. Steam's own dropdown
// menu cannot hold a text field, so this is a modal of its own.
export function LocationPicker({ closeModal, locations, favorites, selected, onPick, onToggleFavorite }: any) {
    const [query, setQuery] = useState("");
    useEffect(markModalShown, []);
    // A second check inside the picker, from when it is drawn: an early press that
    // gets past the page-level guard still picks nothing.
    const drawnAt = useRef(0);
    useLayoutEffect(() => {
        drawnAt.current = Date.now();
    }, []);
    const tooSoon = () => Date.now() - drawnAt.current < MODAL_ECHO_MS;
    // X adds or removes a favorite right here. Only the ★ changes; the list keeps the
    // order it opened with so the cursor stays put.
    const [favs, setFavs] = useState(favorites);
    const toggleFav = (city: any) => {
        if (tooSoon()) return;
        setFavs((list: any) => toggled(list, city));
        onToggleFavorite(city);
    };
    const searching = query.trim() !== "";
    const items = pickerItems(locations, favorites, query, localCountry);

    const pick = (city: any) => {
        if (tooSoon()) return;
        closeModal();
        onPick(city);
    };

    return h(
        ModalRoot,
        { closeModal, onCancel: closeModal },
        // Steam's dialog is 660px wide; the two-line rows read fine in less. Its spacing
        // above and below is trimmed too (24px around it, 11px outside and 24px inside it)
        // so the list gets that height.
        h("style", null, `
            *:has(> .DialogContent .${PICKER_LIST}) { padding-top: 8px !important; padding-bottom: 8px !important; }
            .DialogContent:has(.${PICKER_LIST}) {
                width: ${PICKER_WIDTH} !important; min-width: 0 !important; max-width: ${PICKER_WIDTH} !important;
                margin-top: 0 !important; margin-bottom: 0 !important; padding-top: 20px !important; padding-bottom: 20px !important;
            }`),
        h("div", { style: { fontSize: "20px", fontWeight: "bold", marginBottom: "8px" } }, t("picker.title")),
        // The hint sits over the empty box like a placeholder and lets clicks through.
        h(
            "div",
            { style: { position: "relative" } },
            h(TextField, {
                value: query,
                onChange: (e: any) => setQuery(e.target.value),
            }),
            searching
                ? null
                : h("div", {
                    style: {
                        position: "absolute",
                        left: "14px",
                        top: "50%",
                        transform: "translateY(-50%)",
                        pointerEvents: "none",
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        fontSize: "14px",
                        color: "#8b929a",
                    },
                }, h(SearchIcon, null), t("picker.hint")),
        ),
        h(
            Focusable,
            {
                "flow-children": "vertical",
                className: PICKER_LIST,
                // Short enough that the whole dialog fits on screen. Otherwise Steam also
                // scrolls the dialog itself while the cursor moves down the list.
                style: { display: "flex", flexDirection: "column", gap: "4px", marginTop: "8px", maxHeight: "calc(100vh - 230px)", overflowY: "auto" },
            },
            items.length
                ? items.map((item, index) => h(DialogButton, {
                    key: item.city || "fastest",
                    style: LIST_BUTTON,
                    // Open with "fastest" focused instead of the search box.
                    autoFocus: index === 0 && item.city === FASTEST,
                    onClick: () => pick(item.city),
                    onSecondaryButton: item.city === FASTEST ? undefined : () => toggleFav(item.city),
                    onSecondaryActionDescription: item.city === FASTEST ? undefined
                        : t(favs.includes(item.city) ? "picker.fav_remove" : "picker.fav_add"),
                }, item.city === FASTEST
                    ? h(LocationText, { city: t("fastest"), mark: item.city === selected ? "✓" : "" })
                    : h(LocationText, {
                        loc: item.loc,
                        city: item.city,
                        mark: [item.city === selected ? "✓" : "", favs.includes(item.city) ? "★" : ""].filter(Boolean).join(" "),
                        markColor: item.city === selected ? ON_COLOR : "#f5c542",
                    })))
                : h(Note, null, t("picker.empty")),
        ),
    );
}

export function confirmLogout(onOK: any) {
    if (openerEcho()) return;
    showPanelModal(h(GuardedConfirmModal, {
        strTitle: t("logout.title"),
        strDescription: t("logout.body"),
        strOKButtonText: t("logout"),
        strCancelButtonText: t("cancel"),
        onOK,
        onCancel: () => {},
    }), "logout");
}

export function confirmUninstall(onOK: any) {
    if (openerEcho()) return;
    showPanelModal(h(GuardedConfirmModal, {
        strTitle: t("uninstall.title"),
        strDescription: t("uninstall.body"),
        strOKButtonText: t("uninstall.ok"),
        strCancelButtonText: t("cancel"),
        onOK,
        onCancel: () => {},
    }), "uninstall");
}
