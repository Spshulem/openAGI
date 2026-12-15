/**
 * Code the plugin runs. v1: only `client`.
 */
export type ManifestEntries = {
    /**
     * An ES module in the zip (`client.js`), loaded into the app.
     */
    client?: string;
};
