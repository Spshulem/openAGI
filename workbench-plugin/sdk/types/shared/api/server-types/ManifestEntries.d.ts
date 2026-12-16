/**
 * Code the plugin runs: `client` in the app, `server` on the server (ENG-11509) and `runner` on
 * runners (ENG-11510).
 */
export type ManifestEntries = {
    /**
     * An ES module in the zip (`client.js`), loaded into the app.
     */
    client?: string;
    /**
     * An ES module in the zip (`server.js`) that runs on the server, in a V8 isolate per
     * install (`crate::plugin_runtime`). Its default export gets the `wb` API.
     */
    server?: string;
    /**
     * A JavaScript module in the zip (`runner.mjs`), run with Node next to a project's agents:
     * in the project's sandbox, or on the runner's machine when it has none (ENG-11510,
     * docs/plugins/authoring.md "Runner code"). One bundled file.
     */
    runner?: string;
};
