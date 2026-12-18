import type { InstallTargets } from "./InstallTargets";
import type { PluginBundle } from "./PluginBundle";
/**
 * `GET /plugins/bundles/{plugin_id}/{version}`.
 */
export type BundleDetail = {
    bundle: PluginBundle;
    /**
     * Where the signed-in person may install it.
     */
    targets: InstallTargets;
};
