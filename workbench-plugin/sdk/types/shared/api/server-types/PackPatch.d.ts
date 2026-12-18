/**
 * One sideloaded plugin's patch to a bench's pack.
 */
export type PackPatch = {
    plugin_id: string;
    version: string;
    /**
     * The bundle's `contributes.packPatch` file: a JSON object.
     */
    patch: Record<string, unknown>;
};
