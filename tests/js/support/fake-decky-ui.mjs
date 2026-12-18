// @decky/ui as src/ imports it. Components are only handed to createElement, which
// keeps their names; the functions do nothing unless a test sets globalThis.DFL.

const use = (name) => (...args) => globalThis.DFL?.[name]?.(...args);

export const findSP = use("findSP");
export const getReactRoot = use("getReactRoot");
export const showModal = use("showModal");
export const Navigation = new Proxy({}, { get: (_, key) => globalThis.DFL?.Navigation?.[key] ?? (() => {}) });

export const QuickAccessTab = { Decky: 999 };
export const ButtonItem = "ButtonItem";
export const ConfirmModal = "ConfirmModal";
export const DialogButton = "DialogButton";
export const Field = "Field";
export const Focusable = "Focusable";
export const ModalRoot = "ModalRoot";
export const PanelSection = "PanelSection";
export const PanelSectionRow = "PanelSectionRow";
export const TextField = "TextField";
export const ToggleField = "ToggleField";
