// What Steam puts in the page, not typed here. Decky's API, its UI library and
// React are imported instead.
interface Window {
    LocalizationManager?: any;
    DFL?: any;
    DeckyPluginLoader?: any;
}

// plugin.json, which the build puts in place of this import.
declare module "@decky/manifest" {
    const manifest: { name: string };
    export default manifest;
}
