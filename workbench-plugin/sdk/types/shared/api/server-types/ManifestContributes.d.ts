/**
 * Declarative parts: data, no code.
 */
export type ManifestContributes = {
    /**
     * Theme files in the zip (`themes/dusk.json`), each a JSON object.
     */
    themes: Array<string>;
    /**
     * A pack patch in the zip (`pack.json`), a JSON object.
     */
    packPatch?: string;
};
