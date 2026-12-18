// Layer 8: what starts and stops with the plugin. A module imports only from lower
// layers (the number at the top of each), which tests/js/imports.test.mjs keeps.

import { definePlugin } from "@decky/api";
import manifest from "@decky/manifest";
import { App } from "./panel";
import { h } from "./shared";
import { addHeaderIcon } from "./steam-internals";
import { HeaderIcon, PluginListIcon, setHeaderWorks, startWatching, stopWatching } from "./watch";

export default definePlugin(() => {
    // Toasts a drop also while the Quick Access menu is closed.
    startWatching();
    const removeHeaderIcon = addHeaderIcon(h(HeaderIcon, { key: "adguard-vpn", name: manifest.name }), setHeaderWorks);
    return {
        name: manifest.name,
        content: h(App, null),
        icon: h(PluginListIcon, null),
        onDismount() {
            stopWatching();
            removeHeaderIcon();
            setHeaderWorks(false);  // gone from the header before that is drawn again
        },
    };
});
