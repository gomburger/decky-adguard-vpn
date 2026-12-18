// Layer 2: the calls main.py answers, through @decky/api.

import { addEventListener, callable, removeEventListener } from "@decky/api";

export const getState = callable<any[], any>("get_state");
export const clearError = callable<any[], any>("clear_error");
export const installCli = callable<any[], any>("install_cli");
export const startLogin = callable<any[], any>("start_login");
export const cancelLogin = callable<any[], any>("cancel_login");
export const logout = callable<any[], any>("logout");
export const listLocations = callable<any[], any>("list_locations");
export const connect = callable<any[], any>("connect");
export const disconnect = callable<any[], any>("disconnect");
export const setAutoConnect = callable<any[], any>("set_auto_connect");
export const setTopBarIcon = callable<any[], any>("set_top_bar_icon");
export const toggleFavorite = callable<any[], any>("toggle_favorite");
export const setFavorites = callable<any[], any>("set_favorites");
export const setLocation = callable<any[], any>("set_location");
export const checkUpdate = callable<any[], any>("check_update");
export const updateCli = callable<any[], any>("update_cli");
export const uninstallCli = callable<any[], any>("uninstall_cli");

// The event main.py sends as the state changes (it has the same name).
const STATE_EVENT = "state_changed";

// Decky's API 1 has no events. Where it has them, the backend still may not send
// them (the state's "events"); what is counted on is both (watch.ts).
export const eventsHeard = () => typeof addEventListener === "function";

// Listen to state changes, until the function it returns is called.
export function listenState(handle: (state: any) => void): () => void {
    if (!eventsHeard()) return () => {};
    const listener = addEventListener<[any]>(STATE_EVENT, handle);
    return () => removeEventListener(STATE_EVENT, listener);
}
