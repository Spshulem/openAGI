import type { InstallTargets } from "./InstallTargets";
import type { PluginBundle } from "./PluginBundle";
/**
 * `POST /plugins/bundles`.
 */
export type UploadedBundle = {
    bundle: PluginBundle;
    /**
     * Where the uploader may install it.
     */
    targets: InstallTargets;
    /**
     * False when the same zip was uploaded before (nothing changed).
     */
    created: boolean;
};
