const manifest = {"name":"AdGuard VPN"};
const API_VERSION = 3;
const internalAPIConnection = window.__DECKY_SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED_deckyLoaderAPIInit;
if (!internalAPIConnection) {
    throw new Error('[@decky/api]: Failed to connect to the loader as as the loader API was not initialized. This is likely a bug in Decky Loader.');
}
let api;
try {
    api = internalAPIConnection.connect(API_VERSION, manifest.name);
}
catch {
    api = internalAPIConnection.connect(1, manifest.name);
    console.warn(`[@decky/api] Requested API version ${API_VERSION} but the running loader only supports version 1. Some features may not work.`);
}
if (api._version != API_VERSION) {
    console.warn(`[@decky/api] Requested API version ${API_VERSION} but the running loader only supports version ${api._version}. Some features may not work.`);
}
const callable = api.callable;
const addEventListener = api.addEventListener;
const removeEventListener = api.removeEventListener;
const toaster = api.toaster;
const definePlugin = (fn) => {
    return (...args) => {
        return fn(...args);
    };
};

// Layer 2: the calls main.py answers, through @decky/api.
const getState = callable("get_state");
const clearError = callable("clear_error");
const installCli = callable("install_cli");
const startLogin = callable("start_login");
const cancelLogin = callable("cancel_login");
const logout = callable("logout");
const listLocations = callable("list_locations");
const connect = callable("connect");
const disconnect = callable("disconnect");
const setAutoConnect = callable("set_auto_connect");
const setTopBarIcon = callable("set_top_bar_icon");
const toggleFavorite = callable("toggle_favorite");
const setFavorites = callable("set_favorites");
const setLocation = callable("set_location");
const checkUpdate = callable("check_update");
const updateCli = callable("update_cli");
const uninstallCli = callable("uninstall_cli");
// The event main.py sends as the state changes (it has the same name).
const STATE_EVENT = "state_changed";
// Decky's API 1 has no events. Where it has them, the backend still may not send
// them (the state's "events"); what is counted on is both (watch.ts).
const eventsHeard = () => typeof addEventListener === "function";
// Listen to state changes, until the function it returns is called.
function listenState(handle) {
    if (!eventsHeard())
        return () => { };
    const listener = addEventListener(STATE_EVENT, handle);
    return () => removeEventListener(STATE_EVENT, listener);
}

// Layer 1: calculations with no Steam, Decky or React in them. Tested by
// tests/js/pure.test.mjs, which runs this file as it is.
// The location the backend takes as "fastest".
const FASTEST = "";
// Korean for a Korean locale, English for every other one.
function pickLang(locale) {
    return String(locale).toLowerCase().startsWith("ko") ? "ko" : "en";
}
// The text in the given language, else in English, else the key itself, with
// {name} filled in from vars where vars has it.
function translate(strings, lang, key, vars) {
    const text = strings[lang]?.[key] ?? strings.en[key] ?? key;
    return text.replace(/\{(\w+)\}/g, (match, name) => (vars && name in vars ? vars[name] : match));
}
function flag(iso) {
    if (!/^[A-Z]{2}$/.test(iso || ""))
        return "";
    return String.fromCodePoint(...[...iso].map((c) => 0x1f1a5 + c.charCodeAt(0)));
}
function titleCase(text) {
    return (text || "").toLowerCase().replace(/(^|[\s(-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
}
// The country's name from an Intl.DisplayNames, or "" when it has none but the code.
function countryName(names, iso) {
    try {
        const name = names?.of(iso);
        return name && name !== iso ? name : "";
    }
    catch {
        return "";
    }
}
// Matches city, English or localized country name, or ISO code, ignoring case and spaces.
function matchesQuery(loc, query, localName) {
    const q = query.toLowerCase().replace(/\s+/g, "");
    if (!q)
        return true;
    return [loc.city, loc.country, loc.iso, localName(loc)]
        .some((text) => (text || "").toLowerCase().replace(/\s+/g, "").includes(q));
}
// The location picker's rows: "fastest" first unless searching, then the favorites in
// their own order, then every other location in the backend's order.
function pickerItems(locations, favorites, query, localName) {
    const searching = query.trim() !== "";
    const byCity = (city) => locations.find((loc) => loc.city === city);
    const items = [];
    if (!searching)
        items.push({ city: FASTEST });
    favorites
        .filter((city) => matchesQuery(byCity(city) || { city }, query, localName))
        .forEach((city) => items.push({ city, loc: byCity(city) }));
    locations
        .filter((loc) => !favorites.includes(loc.city) && matchesQuery(loc, query, localName))
        .forEach((loc) => items.push({ city: loc.city, loc }));
    return items;
}
// The list with the city added at the end, or taken out if it was there.
function toggled(list, city) {
    return list.includes(city) ? list.filter((c) => c !== city) : [...list, city];
}
// The order with the item moved one place up (-1) or down (1), or null where it cannot go.
function moved(order, item, step) {
    const i = order.indexOf(item);
    const j = i + step;
    if (i < 0 || j < 0 || j >= order.length)
        return null;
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
function panelView(s) {
    if (!s)
        return "loading";
    if (!s.installed)
        return "notinstalled";
    if (s.blocked)
        return "blocked";
    const loggedIn = s.license?.logged_in;
    if (!loggedIn && !s.ready && !s.login?.active)
        return "checking";
    if (!loggedIn) {
        const login = s.login || {};
        if (!login.active)
            return "login";
        if (!login.url)
            return "login_waiting";
        return "login_link";
    }
    return "main";
}
// The update notice at the top, and the button in the CLI section: "update" to a new
// version, "reinstall" when the installed one is not verified, else none.
function updateView(s) {
    const upd = s.update || {};
    return {
        notice: !!upd.available && s.busy !== "updating",
        button: upd.available ? "update" : !s.verified ? "reinstall" : null,
    };
}
function isConnected(state) {
    return !!(state && state.installed && state.status && state.status.connected);
}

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
// - The header's component, found with DFL.findVar (Decky Loader 4) by its
//   quickAccessHeader prop, the battery in what it draws, by its
//   neverShowBatteryPercent, and React's fibers of the headers already up
//   (addHeaderIcon): no icon in the top bar, its setting is not shown, and the icon in
//   Decky's plugin list turns green instead.
// - DeckyPluginLoader.deckyState.setActivePlugin, Decky's own rather than Steam's
//   (openPluginPanel): the icon opens Decky where it was left, not this panel.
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


// Steam's EGamepadButton codes for the d-pad.
const GAMEPAD_UP = 9;
const GAMEPAD_DOWN = 10;
function steamLocale() {
    return window.LocalizationManager?.m_rgLocalesToUse?.[0] || navigator.language || "en";
}
function openUrl(url) {
    DFL.Navigation.CloseSideMenus();
    DFL.Navigation.NavigateToExternalWeb(url);
}
// Decky's tab of the Quick Access menu, at this plugin's panel.
function openPluginPanel(name) {
    try {
        window.DeckyPluginLoader?.deckyState?.setActivePlugin?.(name);
    }
    catch {
        // Decky changed: its tab opens where it was left.
    }
    DFL.Navigation.OpenQuickAccessMenu(DFL.QuickAccessTab.Decky);
}
// The document Steam draws its menus and modals in, or null.
function menuDocument() {
    try {
        return DFL.findSP?.()?.document || null;
    }
    catch {
        return null;
    }
}
// Give focus the way the controller would, through the navigation node Steam keeps
// for the element: a browser focus moves the highlight, but not where up/down start.
function takeSteamFocus(element) {
    const target = element?.querySelector?.("button, [tabindex]") ?? element;
    if (!target)
        return;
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
function findScroller(element) {
    const view = element?.ownerDocument?.defaultView;
    if (!view)
        return null;
    for (let el = element.parentElement; el; el = el.parentElement) {
        if (/(auto|scroll)/.test(view.getComputedStyle(el).overflowY))
            return el;
    }
    return null;
}
// The first solid background behind the panel, for the pinned status line.
function panelBackground(element) {
    const view = element?.ownerDocument?.defaultView;
    for (let el = element; el && view; el = el.parentElement) {
        const color = view.getComputedStyle(el).backgroundColor;
        if (color && color !== "transparent" && !/rgba\(.*,\s*0\)$/.test(color))
            return color;
    }
    return "#0e141b";
}
// Height of the sticky title Steam keeps at the top of the Quick Access page,
// found as the sticky element (outside the panel) under the scroller's top edge.
function stickyHeaderHeight(scroller, panelEl) {
    const doc = scroller.ownerDocument;
    const view = doc.defaultView;
    const box = scroller.getBoundingClientRect();
    for (const el of doc.elementsFromPoint(box.left + box.width / 2, box.top + 2)) {
        if (panelEl.contains(el) || !scroller.contains(el))
            continue;
        if (view.getComputedStyle(el).position === "sticky")
            return Math.max(0, Math.round(el.getBoundingClientRect().bottom - box.top));
    }
    return 0;
}
// The element in what a component drew whose own component's source has text.
function drawnBy(node, text) {
    if (Array.isArray(node)) {
        for (const child of node) {
            const found = drawnBy(child, text);
            if (found)
                return found;
        }
        return null;
    }
    if (!node?.props)
        return null;
    if (typeof node.type === "function" && String(node.type).includes(text))
        return node;
    return drawnBy(node.props.children, text);
}
// node with the element found put in place of it, and what is around it made anew.
function replaced(node, found, by) {
    if (node === found)
        return by;
    if (Array.isArray(node))
        return node.map((child) => replaced(child, found, by));
    if (!node?.props?.children)
        return node;
    return { ...node, props: { ...node.props, children: replaced(node.props.children, found, by) } };
}
// Draws icon in Steam's header, left of the battery: on its pages, and over a game
// with the Steam or the Quick Access menu open (same as Screen Recorder). works is
// told whether it can be. Returns what takes it out again.
function addHeaderIcon(icon, works) {
    try {
        const header = window.DFL?.findVar?.((value) => !!value?.$$typeof && typeof value.type === "function"
            && String(value.type).includes("quickAccessHeader"));
        if (!header)
            return () => { };
        const original = header.type;
        let removed = false;
        // Steam's controller settings have a header without the battery, so one drawn
        // without it says something only while none was drawn with it.
        let placed = false;
        let told = true;
        const tell = (can) => {
            if (placed)
                return;
            placed = can;
            if (can === told)
                return;
            told = can;
            // Not while React draws.
            setTimeout(() => { if (!removed)
                works(told); });
        };
        const patched = (props) => {
            const drawn = original(props);
            if (removed || !drawn)
                return drawn;
            try {
                const battery = drawnBy(drawn, "neverShowBatteryPercent");
                tell(!!battery);
                return battery ? replaced(drawn, battery, SP_REACT.createElement(SP_REACT.Fragment, { key: battery.key }, icon, battery)) : drawn;
            }
            catch {
                return drawn;
            }
        };
        patched.toString = () => String(original); // still found by what it says
        // The headers already up keep the function they were first drawn with; they take
        // the other the next time they are drawn.
        const swap = (from, to) => {
            if (header.type !== from)
                return; // another plugin's by now, which calls ours
            header.type = to;
            try {
                const left = [DFL.getReactRoot(document.getElementById("root"))];
                while (left.length) {
                    const fiber = left.pop();
                    if (!fiber)
                        continue;
                    for (const side of [fiber, fiber.alternate]) {
                        if (side?.elementType === header && side.type === from)
                            side.type = to;
                    }
                    left.push(fiber.sibling, fiber.child);
                }
            }
            catch {
                // No fibers to read: only headers made from here on change.
            }
        };
        swap(original, patched);
        works(true);
        return () => {
            removed = true;
            swap(patched, original);
        };
    }
    catch {
        // Steam changed: its header stays as it is.
        return () => { };
    }
}

// Layer 1: the plugin's text, by language. Nothing here may call t(): this module
// is read before shared.ts, which makes t() from it.
const STRINGS = {
    en: {
        "busy.reconnecting": "Reconnecting",
        "busy.auto_connecting": "Connecting automatically",
        "busy.installing": "Installing CLI",
        "busy.logging_out": "Logging out",
        "busy.connecting": "Connecting",
        "busy.disconnecting": "Disconnecting",
        "busy.updating": "Updating CLI",
        "busy.uninstalling": "Removing CLI",
        "err.connect_failed": "Connection failed",
        "toast.dropped": "VPN disconnected",
        "err.disconnect_failed": "Could not disconnect",
        "err.arch_unsupported": "No CLI build is available for this device",
        "err.gpgv_missing": "Installation stopped: gpgv is needed to check the signature",
        "err.key_missing": "Installation stopped: the plugin's AdGuard signing key is missing",
        "err.sig_missing": "Installation stopped: the release has no signature file (.sig)",
        "err.sig_invalid": "Installation stopped: the AdGuard signature does not match",
        "err.sig_unknown_key": "Installation stopped: the file is signed with a key other than AdGuard's. AdGuard may have changed its signing key; check for a plugin update.",
        "err.cli_unverified": "The CLI was not run: its AdGuard signature could not be confirmed. Use \"Verify Signature and Reinstall\"",
        "err.run_dir_bad": "The CLI was not run: its protected folder has the wrong owner or permissions",
        "err.archive_bad_path": "The archive contains an invalid path",
        "err.archive_bad_entry": "The archive contains an unexpected item",
        "err.archive_no_cli": "The archive does not contain adguardvpn-cli",
        "err.install_failed": "Installation failed",
        "err.update_failed": "Update failed",
        "err.login_failed": "Login failed",
        "err.login_timeout": "Login timed out",
        "err.update_check_failed": "Could not check for updates",
        "err.uninstall_failed": "Could not remove the CLI",
        "picker.title": "Choose Location",
        "picker.hint": "City, country, or country code",
        "picker.empty": "No results.",
        "picker.fav_add": "Add to Favorites",
        "picker.fav_remove": "Remove from Favorites",
        "fastest": "⚡ Fastest Location",
        "uninstall.title": "Remove AdGuard VPN CLI?",
        "uninstall.body": "This disconnects the VPN, logs out, and deletes the CLI, your login, and the CLI settings. Favorites and the auto-connect setting are kept. To use it again, install the CLI and log in.",
        "uninstall.ok": "Remove",
        "uninstall.button": "Remove AdGuard VPN CLI",
        "cancel": "Cancel",
        "loading": "Loading…",
        "close": "Close",
        "install.title": "Install",
        "install.body": "Downloads AdGuard's official VPN CLI (adguardvpn-cli) from GitHub into the plugin folder.",
        "install.button": "Install AdGuard VPN CLI",
        "checking": "Checking account…",
        "login.title": "Log In",
        "login.required": "Log in with an AdGuard account. Free accounts work too.",
        "login.button": "Log In",
        "login.waiting": "Getting login link…",
        "login.instructions": "Scan the QR code with your phone, or open the link in the Steam browser with the button below. This panel continues automatically when you finish.",
        "login.open": "Open in Browser",
        "status.connected": "Connected · {location}",
        "status.disconnected": "Not connected",
        "vpn.toggle": "VPN Connection",
        "location": "Location",
        "favorite.add": "★ Add to Favorites",
        "locations.refresh": "Refresh Location List",
        "favorites": "Favorites",
        "reorder.start": "Reorder",
        "reorder.save": "Save Order",
        "reorder.hint": "Move with ↑↓, save with X or A, cancel with B",
        "settings": "Settings",
        "auto.label": "Auto-Connect",
        "auto.description": "Connects to the last location when Steam starts",
        "topbar.label": "Top Bar Icon",
        "topbar.description": "Shows a shield in Steam's top bar while connected. When off, the icon in Decky's plugin list turns green instead",
        "topbar.open": "Open AdGuard VPN",
        "account": "Account",
        "account.logged_in": "Logged in",
        "logout": "Log Out",
        "logout.title": "Log out of AdGuard VPN?",
        "logout.body": "This disconnects the VPN and logs out of your AdGuard account. To use it again, log in.",
        "version.unknown": "unknown",
        "version.installed": "Installed version {version}",
        "version.new": "New version {latest} available (current: {version})",
        "version.latest": "Up to date ({version})",
        "signature.ok": "✓ AdGuard official signature verified",
        "signature.none": "AdGuard official signature not verified",
        "update.to": "Update to {version}",
        "update.notice": "AdGuard VPN CLI {latest} is available. You can update it at the bottom of this panel.",
        "update.latest": "the latest version",
        "update.reinstall": "Verify Signature and Reinstall",
        "update.reconnect": " (briefly disconnects)",
        "update.check": "Check for Updates",
        "output.unknown": "AdGuard VPN CLI printed something this plugin does not recognize, so the last known state is shown. Check for a plugin update.",
    },
    ko: {
        "busy.reconnecting": "다시 연결 중",
        "busy.auto_connecting": "자동 연결 중",
        "busy.installing": "CLI 설치 중",
        "busy.logging_out": "로그아웃 중",
        "busy.connecting": "연결 중",
        "busy.disconnecting": "연결 해제 중",
        "busy.updating": "CLI 업데이트 중",
        "busy.uninstalling": "CLI 제거 중",
        "err.connect_failed": "연결 실패",
        "toast.dropped": "VPN 연결이 끊겼습니다",
        "err.disconnect_failed": "연결 해제 실패",
        "err.arch_unsupported": "이 기기용 CLI 파일을 찾지 못했습니다",
        "err.gpgv_missing": "서명을 확인할 gpgv가 없어 설치를 중단했습니다",
        "err.key_missing": "플러그인에 AdGuard 서명 키가 없어 설치를 중단했습니다",
        "err.sig_missing": "릴리스에 서명 파일(.sig)이 없어 설치를 중단했습니다",
        "err.sig_invalid": "AdGuard 서명이 맞지 않아 설치를 중단했습니다",
        "err.sig_unknown_key": "AdGuard 키가 아닌 다른 키로 서명되어 설치를 중단했습니다. AdGuard가 서명 키를 바꿨을 수 있으니 플러그인 업데이트를 확인하세요.",
        "err.cli_unverified": "AdGuard 서명을 확인하지 못해 CLI를 실행하지 않았습니다. \"서명 확인하고 다시 설치\"를 눌러 주세요",
        "err.run_dir_bad": "보호 폴더의 소유자나 권한이 달라 CLI를 실행하지 않았습니다",
        "err.archive_bad_path": "압축 파일 경로가 잘못되었습니다",
        "err.archive_bad_entry": "압축 파일에 예상치 못한 항목이 있습니다",
        "err.archive_no_cli": "압축 파일에 adguardvpn-cli가 없습니다",
        "err.install_failed": "설치 실패",
        "err.update_failed": "업데이트 실패",
        "err.login_failed": "로그인 실패",
        "err.login_timeout": "로그인 시간이 초과되었습니다",
        "err.update_check_failed": "업데이트 확인 실패",
        "err.uninstall_failed": "제거 실패",
        "picker.title": "위치 선택",
        "picker.hint": "도시, 나라 이름(한글/영문) 또는 국가 코드",
        "picker.empty": "검색 결과가 없습니다.",
        "picker.fav_add": "즐겨찾기 추가",
        "picker.fav_remove": "즐겨찾기 해제",
        "fastest": "⚡ 가장 빠른 위치",
        "uninstall.title": "AdGuard VPN CLI를 제거할까요?",
        "uninstall.body": "VPN 연결을 끊고 로그아웃한 뒤 CLI와 로그인 정보, CLI 설정을 지웁니다. 즐겨찾기와 자동 연결 설정은 남습니다. 다시 사용하려면 CLI를 설치하고 로그인해야 합니다.",
        "uninstall.ok": "제거",
        "uninstall.button": "AdGuard VPN CLI 제거",
        "cancel": "취소",
        "loading": "불러오는 중…",
        "close": "닫기",
        "install.title": "설치",
        "install.body": "AdGuard 공식 VPN CLI(adguardvpn-cli)를 GitHub에서 내려받아 플러그인 폴더에 설치합니다.",
        "install.button": "AdGuard VPN CLI 설치",
        "checking": "계정 상태 확인 중…",
        "login.title": "로그인",
        "login.required": "AdGuard 계정으로 로그인해야 합니다. 무료 계정도 사용할 수 있습니다.",
        "login.button": "로그인",
        "login.waiting": "로그인 링크를 받는 중…",
        "login.instructions": "휴대폰으로 QR 코드를 찍거나, 아래 버튼으로 Steam 브라우저에서 열어 로그인하세요. 완료되면 자동으로 넘어갑니다.",
        "login.open": "브라우저에서 열기",
        "status.connected": "연결됨 · {location}",
        "status.disconnected": "연결 안 됨",
        "vpn.toggle": "VPN 연결",
        "location": "위치",
        "favorite.add": "★ 즐겨찾기에 추가",
        "locations.refresh": "위치 목록 새로고침",
        "favorites": "즐겨찾기",
        "reorder.start": "순서 바꾸기",
        "reorder.save": "순서 저장",
        "reorder.hint": "↑↓로 옮기고 X나 A로 저장, B로 취소",
        "settings": "설정",
        "auto.label": "자동 연결",
        "auto.description": "Steam이 시작될 때 마지막 위치로 연결합니다",
        "topbar.label": "상단바 아이콘",
        "topbar.description": "연결된 동안 Steam 상단바에 방패를 표시합니다. 끄면 대신 플러그인 목록의 아이콘이 초록색으로 바뀝니다",
        "topbar.open": "AdGuard VPN 열기",
        "account": "계정",
        "account.logged_in": "로그인됨",
        "logout": "로그아웃",
        "logout.title": "AdGuard VPN에서 로그아웃할까요?",
        "logout.body": "VPN 연결을 끊고 AdGuard 계정에서 로그아웃합니다. 다시 사용하려면 로그인해야 합니다.",
        "version.unknown": "알 수 없음",
        "version.installed": "설치된 버전 {version}",
        "version.new": "새 버전 {latest} 있음 (현재 {version})",
        "version.latest": "최신 버전입니다 ({version})",
        "signature.ok": "✓ AdGuard 공식 서명 확인됨",
        "signature.none": "AdGuard 공식 서명 확인 안 됨",
        "update.to": "{version}로 업데이트",
        "update.notice": "AdGuard VPN CLI 새 버전 {latest}이 나왔습니다. 패널 맨 아래에서 업데이트할 수 있습니다.",
        "update.latest": "최신 버전",
        "update.reinstall": "서명 확인하고 다시 설치",
        "update.reconnect": " (잠시 끊겼다가 다시 연결)",
        "update.check": "업데이트 확인",
        "output.unknown": "AdGuard VPN CLI의 출력을 알아볼 수 없어 마지막으로 확인한 상태를 보여 줍니다. 플러그인 업데이트를 확인하세요.",
    },
};

// Layer 4: what the parts of the UI draw with.

// Loosely typed: Steam's components take props their types do not list.
const h = SP_REACT.createElement;
const ON_COLOR = "#67d28c";
const OFF_COLOR = "#9aa4ae";
const ERROR_COLOR = "#ff7a7a";
const WARN_COLOR = "#ffc83d";
const NOTE = { fontSize: "12px", lineHeight: "15px", color: "#b8bcbf" };
const LIST_BUTTON = { padding: "8px 12px", minWidth: 0, width: "100%" };
// Steam's language when the plugin loads.
const LANG = pickLang(steamLocale());
// Missing Korean strings fall back to English.
function t(key, vars) {
    return translate(STRINGS, LANG, key, vars);
}
function errorText(error) {
    if (!error)
        return "";
    const message = t(`err.${error.code}`);
    // A detail that is itself an error code (why the CLI was refused) is shown as its text.
    const detail = typeof error.detail === "string" && STRINGS.en[`err.${error.detail}`] !== undefined
        ? t(`err.${error.detail}`) : error.detail;
    return detail ? `${message}: ${detail}` : message;
}
let regionNames = null;
try {
    regionNames = new Intl.DisplayNames([LANG], { type: "region" });
}
catch {
    /* country names stay in English */
}
function localCountry(loc) {
    return countryName(regionNames, loc.iso);
}
function Row(...children) {
    return h(DFL.PanelSectionRow, null, ...children);
}
function Note({ children, color }) {
    return h("div", { style: { ...NOTE, color: color || NOTE.color, padding: "4px 0",
            // Korean wraps between words, not inside them; long links still wrap anywhere.
            wordBreak: "keep-all", overflowWrap: "anywhere" } }, children);
}
const SHIELD = "M12 2 4 5v6c0 5 3.4 9.7 8 11 4.6-1.3 8-6 8-11V5l-8-3z";
const CHECK = "M10.5 15.6l-3.2-3.2 1.4-1.4 1.8 1.8 4.8-4.8 1.4 1.4z";
// The check is a hole in the shield, not a colour of its own: the row behind shows
// through, so it stays readable when Steam inverts the focused row.
function ShieldIcon({ on }) {
    return h("svg", { width: "1em", height: "1em", viewBox: "0 0 24 24", fill: "currentColor" }, h("path", { d: on ? SHIELD + CHECK : SHIELD, fillRule: "evenodd", opacity: on ? 1 : 0.85 }));
}
function SearchIcon() {
    return h("svg", { width: "16", height: "16", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2.5, strokeLinecap: "round" }, h("circle", { cx: 10.5, cy: 10.5, r: 6.5 }), h("path", { d: "m15.5 15.5 5 5" }));
}
// Same chevron as the screen recorder plugin's fold button.
function Chevron({ up }) {
    return h("svg", { viewBox: "0 0 24 24", width: 18, height: 18, style: { display: "block" } }, h("path", { d: up ? "M6 15l6-6 6 6" : "M6 9l6 6 6-6", fill: "none", stroke: "currentColor",
        strokeWidth: 2.5, strokeLinecap: "round", strokeLinejoin: "round" }));
}
// Two lines so long names stay readable in the narrow panel:
// flag and city on top, country and ping underneath.
function LocationText({ loc, city, mark, markColor }) {
    const name = loc ? titleCase(loc.city) : titleCase(city);
    const detail = loc
        ? [localCountry(loc) || titleCase(loc.country), loc.ping != null ? `${loc.ping}ms` : ""].filter(Boolean).join(" · ")
        : "";
    return h("div", { style: { display: "flex", flexDirection: "column", alignItems: "flex-start", textAlign: "left", lineHeight: "18px", minWidth: 0 } }, h("div", { style: { fontSize: "15px", fontWeight: 600, whiteSpace: "normal", wordBreak: "break-word" } }, mark ? h("span", { style: { color: markColor || ON_COLOR, marginRight: "6px" } }, mark) : null, loc ? `${flag(loc.iso)} ` : "", name), detail ? h("div", { style: { fontSize: "12px", color: "#b8bcbf", marginTop: "2px" } }, detail) : null);
}

// Layer 5: where focus and scrolling go in the panel as it is rebuilt, and the
// echoed button presses it drops. The Steam behaviour this leans on is listed in
// steam-internals.ts.

// Steam spaces sections 24px apart; the separator line ends each section, so the
// next title sat 25px below it. 9px makes that 10px. Scoped to this panel only and
// keyed on structure rather than Steam's hashed class names.
const PANEL_CLASS = "adguard-vpn-panel";
const PANEL_CSS = `.${PANEL_CLASS} > div:not(style) { margin-bottom: 9px !important; }`;
// Rows that bring the panel back to its top when they get focus. Steam would
// scroll only as far as the row, and when focus comes from far below it jumps
// there at once, cancelling a smooth scroll started from onFocus. With "force"
// Steam leaves the scrolling to fnScrollIntoViewHandler, so one smooth scroll
// to the top is all that runs (same as Screen Recorder 0.10.1).
function TopGroup(...children) {
    let element = null;
    return h("div", { ref: (node) => { element = node; } }, h(DFL.Focusable, {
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
let panelTop = null;
const MODAL_RETURN_MS = 60000;
const modalReturn = { at: 0, scrollTop: null, opener: null };
// The button that opened a modal, found again in the rebuilt panel by this mark.
// A display: contents div adds neither a box nor a navigation node.
const OPENER_ATTR = "data-adguard-vpn-opener";
function Opener(id, child) {
    return h("div", { [OPENER_ATTR]: id, style: { display: "contents" } }, child);
}
function showPanelModal(element, opener) {
    const scroller = findScroller(panelTop);
    modalReturn.at = Date.now();
    modalReturn.scrollTop = scroller ? scroller.scrollTop : null;
    modalReturn.opener = opener || null;
    guardModalOpenEcho();
    DFL.showModal(element);
}
// The A that opens a modal can reach it once more as it appears and press what it
// focused first ("Fastest Location", or Remove in the confirm dialog). A within
// 150 ms of the modal appearing is dropped, caught first in the page the modal is
// drawn in. B is left alone here; the B that closes a modal is handled on the
// panel's side. Touch and the other buttons are left alone too.
let modalShownAt = 0;
const MODAL_ECHO_MS = 150;
const MODAL_GUARD_MS = 1500;
function markModalShown() {
    modalShownAt = Date.now();
}
function guardModalOpenEcho() {
    const page = menuDocument();
    if (!page)
        return;
    modalShownAt = Date.now();
    const dropEcho = (event) => {
        if (Date.now() - modalShownAt >= MODAL_ECHO_MS)
            return;
        event.stopPropagation();
        event.preventDefault();
    };
    page.addEventListener("vgp_onok", dropEcho, true);
    // Long enough for the modal to appear; the check above does the timing.
    setTimeout(() => page.removeEventListener("vgp_onok", dropEcho, true), MODAL_GUARD_MS);
}
// ConfirmModal is Steam's own; this notes when it appears and passes everything on.
function GuardedConfirmModal(props) {
    SP_REACT.useEffect(markModalShown, []);
    return h(DFL.ConfirmModal, props);
}
// The A that closes a modal reaches the menu once more as it shows again and would
// open the modal again (or press whatever Steam focused). No hand presses that soon.
let modalReturnedAt = 0;
const OPENER_ECHO_MS = 150;
function openerEcho() {
    return Date.now() - modalReturnedAt < OPENER_ECHO_MS;
}
// Steam puts focus somewhere 1 to 4 ms after the page shows; if that is not the
// opener, it comes back to it at 20 ms (same as Hangul IME 1.2.5). TakeFocus on
// the node that already has focus changes nothing.
const FOCUS_SETTLE_MS = 20;
// Steam scrolls to a row only when focus moves to it; if focus was already back on
// it, the row could stay out of sight.
function showInPanel(element) {
    const target = element?.querySelector?.("button, [tabindex]") ?? element;
    const scroller = findScroller(target);
    if (!target || !scroller)
        return;
    const box = target.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    if (box.top >= view.top && box.bottom <= view.bottom)
        return;
    target.scrollIntoView({ block: "center", behavior: "auto" });
}
function focusOnceShown(findOpener) {
    const page = panelTop?.ownerDocument;
    if (!page)
        return undefined;
    let timer = null;
    const focusSoon = () => {
        modalReturnedAt = Date.now();
        panelShownAt = Date.now();
        timer = setTimeout(() => {
            const opener = findOpener();
            if (!opener)
                return;
            takeSteamFocus(opener);
            showInPanel(opener);
        }, FOCUS_SETTLE_MS);
    };
    const onShown = () => {
        if (page.visibilityState !== "visible")
            return;
        page.removeEventListener("visibilitychange", onShown);
        focusSoon();
    };
    if (page.visibilityState === "visible")
        focusSoon();
    else
        page.addEventListener("visibilitychange", onShown);
    return () => {
        page.removeEventListener("visibilitychange", onShown);
        clearTimeout(timer);
    };
}
function resetPanelScroll() {
    const timer = setTimeout(() => {
        const scroller = findScroller(panelTop);
        if (!scroller)
            return;
        const focused = panelTop.querySelector(".gpfocus");
        if (focused) {
            const scrollerTop = scroller.getBoundingClientRect().top;
            const bottomAtTop = focused.getBoundingClientRect().bottom - scrollerTop + scroller.scrollTop;
            if (bottomAtTop > scroller.clientHeight)
                return;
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
function dropEchoedBack(event) {
    if (Date.now() - panelShownAt >= BACK_ECHO_MS)
        return;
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
function markPanelAsked() {
    panelAskedAt = Date.now();
}
function dropEchoedOk(event) {
    const now = Date.now();
    if (now - panelAskedAt >= PANEL_OPEN_MS || now - Math.max(panelAskedAt, panelShownAt) >= OK_ECHO_MS)
        return;
    event.stopPropagation();
    event.preventDefault();
}
function panelRef(element) {
    panelTop = element;
    if (element && !echoGuarded.has(element)) {
        echoGuarded.add(element);
        element.addEventListener("vgp_oncancel", dropEchoedBack);
        // Before the row it is meant for hears it.
        element.addEventListener("vgp_onok", dropEchoedOk, true);
    }
}
function panel(sections) {
    return h("div", { className: PANEL_CLASS, ref: panelRef }, h("style", null, PANEL_CSS), ...sections);
}
// The panel's part in App: opened anew, to the top; rebuilt after a modal, back to
// where it was, before it is drawn, and focus back on the button that opened it.
// Also notes when the panel is built or the menu shows again, for the echoed B.
function usePanelReturn() {
    const [backFromModal] = SP_REACT.useState(() => modalReturn.at > 0 && Date.now() - modalReturn.at < MODAL_RETURN_MS);
    SP_REACT.useLayoutEffect(() => {
        const scroller = findScroller(panelTop);
        if (backFromModal && scroller && modalReturn.scrollTop !== null)
            scroller.scrollTop = modalReturn.scrollTop;
    }, []);
    SP_REACT.useEffect(() => {
        if (!backFromModal)
            return resetPanelScroll();
        const opener = modalReturn.opener;
        modalReturn.at = 0;
        modalReturn.scrollTop = null;
        modalReturn.opener = null;
        return focusOnceShown(() => (opener ? panelTop?.querySelector(`[${OPENER_ATTR}="${opener}"]`) : null));
    }, []);
    SP_REACT.useEffect(() => {
        panelShownAt = Date.now();
        const page = panelTop?.ownerDocument;
        if (!page)
            return undefined;
        const onVisibility = () => {
            if (page.visibilityState === "visible")
                panelShownAt = Date.now();
        };
        page.addEventListener("visibilitychange", onVisibility);
        return () => page.removeEventListener("visibilitychange", onVisibility);
    }, []);
}

// Layer 6: the location picker and the confirm dialogs, each a modal over the menu.

const PICKER_LIST = "adguard-vpn-picker-list";
const PICKER_WIDTH = "480px";
// The location picker: search box on top, list underneath. Steam's own dropdown
// menu cannot hold a text field, so this is a modal of its own.
function LocationPicker({ closeModal, locations, favorites, selected, onPick, onToggleFavorite }) {
    const [query, setQuery] = SP_REACT.useState("");
    SP_REACT.useEffect(markModalShown, []);
    // A second check inside the picker, from when it is drawn: an early press that
    // gets past the page-level guard still picks nothing.
    const drawnAt = SP_REACT.useRef(0);
    SP_REACT.useLayoutEffect(() => {
        drawnAt.current = Date.now();
    }, []);
    const tooSoon = () => Date.now() - drawnAt.current < MODAL_ECHO_MS;
    // X adds or removes a favorite right here. Only the ★ changes; the list keeps the
    // order it opened with so the cursor stays put.
    const [favs, setFavs] = SP_REACT.useState(favorites);
    const toggleFav = (city) => {
        if (tooSoon())
            return;
        setFavs((list) => toggled(list, city));
        onToggleFavorite(city);
    };
    const searching = query.trim() !== "";
    const items = pickerItems(locations, favorites, query, localCountry);
    const pick = (city) => {
        if (tooSoon())
            return;
        closeModal();
        onPick(city);
    };
    return h(DFL.ModalRoot, { closeModal, onCancel: closeModal }, 
    // Steam's dialog is 660px wide; the two-line rows read fine in less. Its spacing
    // above and below is trimmed too (24px around it, 11px outside and 24px inside it)
    // so the list gets that height.
    h("style", null, `
            *:has(> .DialogContent .${PICKER_LIST}) { padding-top: 8px !important; padding-bottom: 8px !important; }
            .DialogContent:has(.${PICKER_LIST}) {
                width: ${PICKER_WIDTH} !important; min-width: 0 !important; max-width: ${PICKER_WIDTH} !important;
                margin-top: 0 !important; margin-bottom: 0 !important; padding-top: 20px !important; padding-bottom: 20px !important;
            }`), h("div", { style: { fontSize: "20px", fontWeight: "bold", marginBottom: "8px" } }, t("picker.title")), 
    // The hint sits over the empty box like a placeholder and lets clicks through.
    h("div", { style: { position: "relative" } }, h(DFL.TextField, {
        value: query,
        onChange: (e) => setQuery(e.target.value),
    }), searching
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
        }, h(SearchIcon, null), t("picker.hint"))), h(DFL.Focusable, {
        "flow-children": "vertical",
        className: PICKER_LIST,
        // Short enough that the whole dialog fits on screen. Otherwise Steam also
        // scrolls the dialog itself while the cursor moves down the list.
        style: { display: "flex", flexDirection: "column", gap: "4px", marginTop: "8px", maxHeight: "calc(100vh - 230px)", overflowY: "auto" },
    }, items.length
        ? items.map((item, index) => h(DFL.DialogButton, {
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
        : h(Note, null, t("picker.empty"))));
}
function confirmLogout(onOK) {
    if (openerEcho())
        return;
    showPanelModal(h(GuardedConfirmModal, {
        strTitle: t("logout.title"),
        strDescription: t("logout.body"),
        strOKButtonText: t("logout"),
        strCancelButtonText: t("cancel"),
        onOK,
        onCancel: () => { },
    }), "logout");
}
function confirmUninstall(onOK) {
    if (openerEcho())
        return;
    showPanelModal(h(GuardedConfirmModal, {
        strTitle: t("uninstall.title"),
        strDescription: t("uninstall.body"),
        strOKButtonText: t("uninstall.ok"),
        strCancelButtonText: t("cancel"),
        onOK,
        onCancel: () => { },
    }), "uninstall");
}

// Layer 6: the last state from the backend, kept between panel opens, the icons in
// Steam's header and Decky's plugin list that show it, and the toast when the VPN drops.
// Kept between panel opens so the panel can draw immediately instead of
// waiting for the backend's first answer.
let lastState = null;
let lastLocations = [];
function cachedState() {
    return lastState;
}
function cachedLocations() {
    return lastLocations;
}
function rememberLocations(list) {
    lastLocations = list;
}
// The newest state seen (its seq): an answer that comes after a newer event must
// not undo it. Drops the backend counted, as last seen; null until the first state,
// which only sets what counts as new.
let lastSeq = 0;
let seenDrops = null;
// The backend's run the drops were counted in: a new one counts from 0 again.
let seenBoot = null;
// Whether the backend, as it last said, sends state events.
let backendSends = false;
// A new state from the backend, answered or told: kept, the icons told, and a
// toast for each drop the backend counted since the last one seen.
function rememberState(next) {
    if (next && next.seq < lastSeq)
        return;
    if (next) {
        lastSeq = next.seq ?? lastSeq;
        if (typeof next.drops === "number") {
            const restarted = seenBoot !== null && next.boot !== undefined && next.boot !== seenBoot;
            const before = restarted ? 0 : seenDrops;
            if (before !== null && next.drops > before)
                toaster?.toast?.({ title: "AdGuard VPN", body: t("toast.dropped") });
            seenDrops = next.drops;
        }
        if (typeof next.boot === "string")
            seenBoot = next.boot;
        if (typeof next.events === "boolean")
            backendSends = next.events;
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
let unlisten = null;
let fallback = null;
const askState = () => getState().then(rememberState).catch((e) => console.error("[AdGuard VPN]", e));
// An event carries only the connection and the drop count (no account, no login):
// it updates those in the last state, which keeps the rest. With nothing kept yet,
// the whole state is asked for too.
function stateTold(told) {
    const hadState = !!lastState;
    rememberState({ ...(lastState || {}), ...told });
    if (!hadState)
        askState();
}
function setFallback() {
    const needed = watching && !(eventsHeard() && backendSends) && isConnected(lastState);
    if (needed && !fallback)
        fallback = setInterval(askState, FALLBACK_MS);
    else if (!needed && fallback) {
        clearInterval(fallback);
        fallback = null;
    }
}
// From the plugin's load until it is unloaded.
function startWatching() {
    watching = true;
    unlisten = listenState(stateTold);
    askState();
}
function stopWatching() {
    watching = false;
    unlisten?.();
    unlisten = null;
    setFallback();
}
// Where the connection shows with the panel closed: the icon in Steam's header, or,
// with that turned off or not possible (addHeaderIcon), the colour of the icon in
// Decky's plugin list. Both are told right away when the state changes.
const iconListeners = new Set();
let headerWorks = false;
function notifyIcons() {
    iconListeners.forEach((listener) => listener());
}
function setHeaderWorks(works) {
    headerWorks = works;
    notifyIcons();
}
function headerIconWorks() {
    return headerWorks;
}
const shownInHeader = () => headerWorks && lastState?.prefs?.top_bar_icon === true;
const inHeader = () => isConnected(lastState) && shownInHeader();
const inList = () => isConnected(lastState) && !shownInHeader();
function useIcon(shown) {
    const [on, setOn] = SP_REACT.useState(shown());
    SP_REACT.useEffect(() => {
        const listener = () => setOn(shown());
        iconListeners.add(listener);
        listener(); // what changed since it was drawn
        return () => { iconListeners.delete(listener); };
    }, []);
    return on;
}
// As Steam's own icons there: focused it turns white, and pressed it opens the panel.
const HEADER_ICON_STYLE = `
.adguard-vpn-header-icon { width: 40px; height: 40px; display: flex; align-items: center; justify-content: center; cursor: pointer; font-size: 18px; color: ${ON_COLOR}; }
.adguard-vpn-header-icon:hover { background: #ffffff4d; }
.adguard-vpn-header-icon.gpfocus { background: #fff; }`;
function HeaderButton({ name }) {
    const element = SP_REACT.useRef(null);
    SP_REACT.useLayoutEffect(() => () => {
        // Gone while focused, as after a drop: the battery next to it takes the focus,
        // which would else be nowhere.
        const next = element.current?.classList.contains("gpfocus") && element.current.nextElementSibling;
        if (next)
            setTimeout(() => takeSteamFocus(next));
    }, []);
    return h(DFL.Focusable, {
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
function HeaderIcon({ name }) {
    return useIcon(inHeader) ? h(HeaderButton, { name }) : null;
}
// Each time the list appears its icon asks for the state (catching auto-connect at
// startup or a drop while the panel was closed). get_state answers with what the
// backend last knew and then checks again in the background; a change it finds comes
// as an event, and without events the icon asks once more after that check.
const LIST_ICON_RECHECK_MS = 2500;
function PluginListIcon() {
    const green = useIcon(inList);
    SP_REACT.useEffect(() => {
        const check = () => getState()
            .then((next) => {
            if (!next)
                return;
            rememberState(next);
        })
            .catch((e) => console.error("[AdGuard VPN]", e));
        check();
        const recheck = setTimeout(() => {
            if (!(eventsHeard() && backendSends))
                check();
        }, LIST_ICON_RECHECK_MS);
        return () => clearTimeout(recheck);
    }, []);
    return h("span", { style: { display: "flex", color: green ? ON_COLOR : undefined } }, h(ShieldIcon, { on: true }));
}

// Layer 7: the Quick Access panel.

const POLL_MS = 2000;
const FAST_POLL_MS = 500;
// Rows of "1"/"0" from the backend's QR encoder, drawn as one SVG path.
// Dark on white with a 4-module quiet zone so phone cameras read it reliably.
function QrCode({ rows }) {
    const n = rows.length;
    const quiet = 4;
    let d = "";
    rows.forEach((row, y) => {
        let x = 0;
        while (x < n) {
            if (row[x] !== "1") {
                x++;
                continue;
            }
            const start = x;
            while (x < n && row[x] === "1")
                x++;
            d += `M${start + quiet} ${y + quiet}h${x - start}v1h${start - x}z`;
        }
    });
    const full = n + quiet * 2;
    return h("div", { style: { display: "flex", justifyContent: "center", padding: "6px 0" } }, h("svg", {
        viewBox: `0 0 ${full} ${full}`,
        width: 180,
        height: 180,
        shapeRendering: "crispEdges",
        style: { background: "#fff", borderRadius: "6px" },
    }, h("path", { d, fill: "#000" })));
}
// Measured on the Deck: Steam's row separators sit 9px under the button.
const SECTION_DIVIDER = { height: "1px", background: "rgba(255, 255, 255, 0.1)", marginTop: "7px" };
const GRAB_COLOR = "#1a9fff";
const GRABBED = { boxShadow: `0 0 0 2px ${GRAB_COLOR}` };
function StatusLine({ connected, text }) {
    return h("div", { style: { display: "flex", alignItems: "center", gap: "8px", fontSize: "15px", padding: "4px 0", color: connected ? ON_COLOR : OFF_COLOR } }, h(ShieldIcon, { on: connected }), h("span", null, text));
}
function App() {
    const [s, setS] = SP_REACT.useState(cachedState());
    const [locations, setLocationsRaw] = SP_REACT.useState(cachedLocations());
    const [pending, setPending] = SP_REACT.useState(false);
    const alive = SP_REACT.useRef(true);
    const setLocations = SP_REACT.useCallback((list) => {
        rememberLocations(list);
        setLocationsRaw(list);
    }, []);
    const apply = SP_REACT.useCallback((next) => {
        if (!next)
            return;
        rememberState(next);
        if (alive.current)
            setS(next);
    }, []);
    const run = SP_REACT.useCallback(async (fn) => {
        setPending(true);
        try {
            apply(await fn());
        }
        catch (e) {
            console.error("[AdGuard VPN]", e);
        }
        finally {
            if (alive.current)
                setPending(false);
        }
    }, [apply]);
    SP_REACT.useEffect(() => {
        alive.current = true;
        let timer;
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
            if (alive.current)
                timer = setTimeout(tick, delay);
        };
        tick();
        return () => {
            alive.current = false;
            clearTimeout(timer);
        };
    }, [apply]);
    const loggedIn = s?.license?.logged_in;
    SP_REACT.useEffect(() => {
        if (!loggedIn)
            return;
        listLocations(false).then((list) => list && list.length && setLocations(list)).catch(() => { });
    }, [loggedIn, setLocations]);
    // Reordering favorites: X starts it on the focused row, ↑↓ move that row, X or A
    // saves and B cancels. `order` holds the unsaved order while it runs.
    const [order, setOrder] = SP_REACT.useState(null);
    const [grabbed, setGrabbed] = SP_REACT.useState(null);
    const navRefs = SP_REACT.useRef({});
    const refocus = SP_REACT.useRef(null);
    const navRef = (city) => navRefs.current[city] || (navRefs.current[city] = SP_REACT.createRef());
    SP_REACT.useEffect(() => {
        // Moving a row moves its button in the DOM, which drops gamepad focus; put it back.
        const city = refocus.current;
        if (!city)
            return;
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
    const statusRef = SP_REACT.useRef(null);
    const [pin, setPin] = SP_REACT.useState(null); // { background, top, left, right } while shown, else null
    const pinWanted = !!(s && s.status && s.status.connected);
    SP_REACT.useEffect(() => {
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
            setPin((old) => (old && old.top === top && old.left === left && old.right === right ? old : { background, top, left, right }));
        };
        update();
        scroller.addEventListener("scroll", update, { passive: true });
        return () => scroller.removeEventListener("scroll", update);
    }, [pinWanted]);
    const view = panelView(s);
    if (view === "loading") {
        return h(DFL.PanelSection, null, Row(h(Note, null, t("loading"))));
    }
    const busy = pending || !!s.busy;
    const sections = [];
    if (s.error) {
        sections.push(h(DFL.PanelSection, { key: "error" }, Row(h(Note, { color: ERROR_COLOR }, errorText(s.error))), Row(h(DFL.ButtonItem, { layout: "below", onClick: () => run(clearError) }, t("close")))));
    }
    if (view === "notinstalled") {
        sections.push(h(DFL.PanelSection, { key: "install", title: t("install.title") }, Row(h(Note, null, t("install.body"))), Row(h(DFL.ButtonItem, { layout: "below", disabled: busy, onClick: () => { if (!openerEcho())
                run(installCli); } }, s.busy ? t(`busy.${s.busy}`) : t("install.button")))));
        return panel(sections);
    }
    if (view === "blocked") {
        // The backend refused to run the CLI: login and VPN state are unknown, so offer only the fix.
        sections.push(h(DFL.PanelSection, { key: "blocked", title: "AdGuard VPN CLI" }, Row(h(Note, null, t("signature.none"))), Row(h(DFL.ButtonItem, { layout: "below", disabled: busy, onClick: () => run(updateCli) }, s.busy ? t(`busy.${s.busy}`) : t("update.reinstall"))), Row(Opener("uninstall", h(DFL.ButtonItem, {
            layout: "below",
            disabled: busy,
            onClick: () => confirmUninstall(() => run(uninstallCli)),
        }, t("uninstall.button"))))));
        return panel(sections);
    }
    if (s.unknown_output?.length) {
        // The backend kept the last state because the CLI's output was in no known form.
        sections.push(h(DFL.PanelSection, { key: "unknown-output" }, Row(h(Note, { color: WARN_COLOR }, t("output.unknown")))));
    }
    if (view === "checking") {
        // First check since Decky started has not finished; don't flash the login screen.
        sections.push(h(DFL.PanelSection, { key: "checking" }, Row(h(Note, null, t("checking")))));
        return panel(sections);
    }
    if (view !== "main") {
        const login = s.login || {};
        const rows = [];
        if (view === "login") {
            rows.push(Row(h(Note, null, t("login.required"))));
            rows.push(Row(h(DFL.ButtonItem, { layout: "below", disabled: busy, onClick: () => { if (!openerEcho())
                    run(startLogin); } }, t("login.button"))));
        }
        else if (view === "login_waiting") {
            rows.push(Row(h(Note, null, t("login.waiting"))));
            if (login.output)
                rows.push(Row(h(Note, null, login.output.split("\n").slice(-3).join("\n"))));
            rows.push(Row(h(DFL.ButtonItem, { layout: "below", onClick: () => run(cancelLogin) }, t("cancel"))));
        }
        else {
            rows.push(Row(h(Note, null, t("login.instructions"))));
            if (login.qr && login.qr.length)
                rows.push(Row(h(QrCode, { rows: login.qr })));
            if (login.code) {
                rows.push(Row(h("div", {
                    style: { fontSize: "22px", fontWeight: "bold", letterSpacing: "2px", textAlign: "center", padding: "6px 0" },
                }, login.code)));
            }
            rows.push(Row(h(DFL.ButtonItem, { layout: "below", onClick: () => openUrl(login.url) }, t("login.open"))));
            rows.push(Row(h(Note, null, login.url)));
            rows.push(Row(h(DFL.ButtonItem, { layout: "below", onClick: () => run(cancelLogin) }, t("cancel"))));
        }
        sections.push(h(DFL.PanelSection, { key: "login", title: t("login.title") }, ...rows));
        if (view === "login") {
            sections.push(h(DFL.PanelSection, { key: "uninstall", title: "AdGuard VPN CLI" }, Row(Opener("uninstall", h(DFL.ButtonItem, {
                layout: "below",
                disabled: busy,
                onClick: () => confirmUninstall(() => run(uninstallCli)),
            }, t("uninstall.button"))))));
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
    const isFavorite = (city) => favorites.includes(city);
    const findLocation = (city) => locations.find((loc) => loc.city === city);
    const selected = s.prefs.location || FASTEST;
    const connectedCity = connected ? (s.status.location || "").toLowerCase() : "";
    // Picking a location only remembers it, unless the VPN is on: then it switches over.
    const chooseLocation = (city) => {
        if (city === selected && (!connected || connectedCity === city.toLowerCase()))
            return;
        run(() => (connected ? connect(city) : setLocation(city)));
    };
    // A span, not a div: the panel's spacing rule applies to its divs.
    sections.unshift(h("span", { key: "pin", style: { display: "block", position: "sticky", top: pin ? pin.top : 0, height: 0, zIndex: 20 } }, connected && pin ? h("div", {
        // The background spans the panel to hide what scrolls under it; the line
        // below matches Steam's row separators, with a little room under it.
        style: { position: "absolute", top: 0, left: 0, right: 0, background: pin.background, padding: `6px ${pin.right}px 6px ${pin.left}px` },
    }, h("div", { style: { paddingBottom: "4px", borderBottom: "1px solid rgba(255, 255, 255, 0.1)" } }, h(StatusLine, { connected, text: statusText }))) : null));
    sections.push(h(DFL.PanelSection, { key: "vpn", title: "VPN" }, Row(h("div", { ref: statusRef }, h(StatusLine, { connected, text: statusText }))), 
    // Focusing the switch brings the panel back to its top, status line included.
    Row(TopGroup(h(DFL.ToggleField, {
        label: t("vpn.toggle"),
        checked: connected,
        disabled: busy,
        onChange: (on) => run(() => (on ? connect(null) : disconnect())),
    }))), 
    // The label sits above so the button can use the panel's full width.
    Row(h(DFL.Field, {
        label: t("location"),
        childrenLayout: "below",
        childrenContainerWidth: "max",
    }, Opener("location", h(DFL.DialogButton, {
        style: { ...LIST_BUTTON, display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" },
        disabled: busy,
        onClick: () => {
            if (openerEcho())
                return;
            showPanelModal(h(LocationPicker, {
                locations,
                favorites,
                selected,
                onPick: chooseLocation,
                onToggleFavorite: (city) => run(() => toggleFavorite(city)),
            }), "location");
        },
    }, 
    // Same two lines as the favorites, so long country names stay readable.
    selected === FASTEST
        ? h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 } }, t("fastest"))
        : h(LocationText, { loc: findLocation(selected), city: selected }), h("span", { style: { flexShrink: 0, opacity: 0.7, display: "flex", alignItems: "center", gap: "4px" } }, "🔍", h(Chevron, null)))))), selected !== FASTEST && !isFavorite(selected)
        ? Row(h(DFL.ButtonItem, {
            layout: "below",
            onClick: () => run(() => toggleFavorite(selected)),
        }, t("favorite.add")))
        : null, Row(h(DFL.ButtonItem, {
        layout: "below",
        disabled: busy,
        onClick: () => listLocations(true).then((list) => list && list.length && setLocations(list)).catch(() => { }),
    }, t("locations.refresh")))));
    const reordering = order !== null;
    const startReorder = (city) => {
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
    const moveGrabbed = (step) => {
        const next = moved(order, grabbed, step);
        if (!next)
            return;
        refocus.current = grabbed;
        setOrder(next);
    };
    if (favorites.length) {
        const shown = reordering ? order.filter((city) => favorites.includes(city)) : favorites;
        sections.push(h(DFL.PanelSection, { key: "favorites", title: t("favorites") }, reordering ? Row(h(Note, null, t("reorder.hint"))) : null, ...shown.map((city) => {
            const here = connectedCity && connectedCity === city.toLowerCase();
            const isGrabbed = reordering && city === grabbed;
            const mark = isGrabbed ? "↕" : here ? "●" : (!connected && city === selected ? "✓" : "");
            return Row(h(DFL.Focusable, {
                key: city,
                "flow-children": "horizontal",
                style: { display: "flex", gap: "6px", padding: "2px 0", alignItems: "stretch" },
                onSecondaryButton: () => (reordering ? saveOrder() : startReorder(city)),
                onSecondaryActionDescription: reordering ? t("reorder.save") : t("reorder.start"),
                onCancelButton: reordering ? stopReorder : undefined,
                onCancelActionDescription: reordering ? t("cancel") : undefined,
                // While reordering the cursor stays on the grabbed row; ↑↓ move the row instead.
                onGamepadDirection: reordering
                    ? (e) => {
                        const button = e?.detail?.button;
                        if (button === GAMEPAD_UP)
                            moveGrabbed(-1);
                        else if (button === GAMEPAD_DOWN)
                            moveGrabbed(1);
                        return true;
                    }
                    : undefined,
            }, h(DFL.DialogButton, {
                navRef: navRef(city),
                style: { ...LIST_BUTTON, flex: 1, width: "auto", ...(isGrabbed ? GRABBED : null) },
                disabled: reordering ? false : busy || here,
                onOKActionDescription: reordering ? t("reorder.save") : undefined,
                onClick: () => (reordering ? saveOrder() : chooseLocation(city)),
            }, h(LocationText, { loc: findLocation(city), city, mark, markColor: isGrabbed ? GRAB_COLOR : undefined })), h(DFL.DialogButton, {
                style: { width: "44px", minWidth: "44px", padding: 0, opacity: reordering ? 0.35 : undefined },
                disabled: busy,
                onClick: () => (reordering ? saveOrder() : run(() => toggleFavorite(city))),
            }, "✕")));
        }), 
        // Steam's own rows end with a separator 9px under the button and the next
        // title follows 25px later; this matches it (the row above adds 2px padding).
        h("div", { key: "divider", style: SECTION_DIVIDER })));
    }
    sections.push(h(DFL.PanelSection, { key: "settings", title: t("settings") }, Row(h(DFL.ToggleField, {
        label: t("auto.label"),
        description: t("auto.description"),
        checked: !!s.prefs.auto_connect,
        onChange: (on) => run(() => setAutoConnect(on)),
    })), headerIconWorks() ? Row(h(DFL.ToggleField, {
        label: t("topbar.label"),
        description: t("topbar.description"),
        checked: !!s.prefs.top_bar_icon,
        onChange: (on) => run(() => setTopBarIcon(on)),
    })) : null));
    const lic = s.license;
    sections.push(h(DFL.PanelSection, { key: "account", title: t("account") }, Row(h(DFL.Field, { label: lic.email || t("account.logged_in"), description: [lic.tier, lic.valid_until && `~${lic.valid_until}`].filter(Boolean).join(" · ") || undefined })), Row(Opener("logout", h(DFL.ButtonItem, { layout: "below", disabled: busy, onClick: () => confirmLogout(() => run(logout)) }, t("logout"))))));
    const upd = s.update || {};
    const updates = updateView(s);
    // The update button lives at the bottom; say so at the top where it is seen.
    if (updates.notice) {
        sections.unshift(h(DFL.PanelSection, { key: "update-notice" }, Row(h(Note, { color: ON_COLOR }, t("update.notice", { latest: upd.latest || t("update.latest") })))));
    }
    const updateNote = !upd.checked
        ? t("version.installed", { version: s.version || t("version.unknown") })
        : upd.available
            ? t("version.new", { latest: upd.latest, version: s.version || t("version.unknown") })
            : t("version.latest", { version: s.version || upd.latest });
    sections.push(h(DFL.PanelSection, { key: "update", title: "AdGuard VPN CLI" }, Row(h(Note, { color: upd.available ? ON_COLOR : undefined }, updateNote)), Row(h(Note, null, s.verified
        ? t("signature.ok")
        : t("signature.none"))), updates.button
        ? Row(h(DFL.ButtonItem, { layout: "below", disabled: busy, onClick: () => run(updateCli) }, (updates.button === "update" ? t("update.to", { version: upd.latest || t("update.latest") }) : t("update.reinstall"))
            + (connected ? t("update.reconnect") : "")))
        : null, Row(h(DFL.ButtonItem, { layout: "below", disabled: busy, onClick: () => run(checkUpdate) }, t("update.check"))), Row(Opener("uninstall", h(DFL.ButtonItem, {
        layout: "below",
        disabled: busy,
        onClick: () => confirmUninstall(() => {
            setLocations([]);
            run(uninstallCli);
        }),
    }, t("uninstall.button"))))));
    return panel(sections);
}

// Layer 8: what starts and stops with the plugin. A module imports only from lower
// layers (the number at the top of each), which tests/js/imports.test.mjs keeps.
var index = definePlugin(() => {
    // Toasts a drop also while the Quick Access menu is closed.
    startWatching();
    const removeHeaderIcon = addHeaderIcon(h(HeaderIcon, { key: "adguard-vpn", name: {"name":"AdGuard VPN"}.name }), setHeaderWorks);
    return {
        name: {"name":"AdGuard VPN"}.name,
        content: h(App, null),
        icon: h(PluginListIcon, null),
        onDismount() {
            stopWatching();
            removeHeaderIcon();
            setHeaderWorks(false); // gone from the header before that is drawn again
        },
    };
});

export { index as default };
//# sourceMappingURL=index.js.map
