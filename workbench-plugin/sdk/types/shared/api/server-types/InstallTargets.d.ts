/**
 * Where the signed-in person may install a plugin: what the install dialog offers.
 */
export type InstallTargets = {
    /**
     * Just for themselves: the plugin is personal-safe.
     */
    user: boolean;
    /**
     * Benches they may install it on: those they administer, or every bench for a workspace
     * admin. Archived benches aren't listed.
     */
    benches: Array<string>;
    /**
     * All benches, and everyone: workspace admins.
     */
    all_benches: boolean;
    workspace: boolean;
};
