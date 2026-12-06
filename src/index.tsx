// Layer 8: what starts and stops with the plugin. A module imports only from lower
// layers (the number at the top of each), which tests/js/imports.test.mjs keeps.

import { definePlugin } from "@decky/api";
import manifest from "@decky/manifest";
import { App } from "./panel";
import { h } from "./shared";
import { PluginListIcon, startWatching, stopWatching } from "./watch";

export default definePlugin(() => {
    // Toasts a drop also while the Quick Access menu is closed.
    startWatching();
    return {
        name: manifest.name,
        content: h(App, null),
        icon: h(PluginListIcon, null),
        onDismount() {
            stopWatching();
        },
    };
});
