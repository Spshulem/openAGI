import type { InstallMode } from "./InstallMode";
import type { InstallTarget } from "./InstallTarget";
/**
 * One install of a sideloaded plugin (a `plugin_installs` row).
 */
export type PluginInstall = {
    id: string;
    plugin_id: string;
    /**
     * The pinned version.
     */
    version: string;
    /**
     * The version before its last update: what `POST …/rollback` goes back to. Null when it
     * hasn't been updated, or was just rolled back.
     */
    previous_version: string | null;
    /**
     * The bundle's hash, for its files (`/plugins/files/{sha256}/…`).
     */
    sha256: string;
    target: InstallTarget;
    /**
     * The person (`user`) or bench (`bench`); null for `all_benches` and `workspace`.
     */
    target_id: string | null;
    mode: InstallMode;
    enabled: boolean;
    /**
     * The scopes the installer approved: every scope the manifest lists.
     */
    granted_scopes: Array<string>;
    settings: Record<string, unknown>;
    installed_by: string | null;
    installed_at: string;
    updated_by: string | null;
    updated_at: string;
    /**
     * The signed-in person's own choice for a `workspace` install (`PUT …/mine`): on, off, or
     * null for none. Without one, `available` is off for them and `default` is on.
     */
    mine: boolean | null;
    /**
     * Its bundle is trusted (the starter set): it loads with sideloading off.
     */
    trusted: boolean;
    /**
     * For an `all_benches` install: the benches that turned it off for themselves
     * (`PUT …/benches/{bench_id}`), of those the signed-in person can see. It doesn't reach
     * them. Empty for other installs.
     */
    off_benches: Array<string>;
};
