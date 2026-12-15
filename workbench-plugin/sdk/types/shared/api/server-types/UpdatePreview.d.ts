import type { CollectionConversion } from "./CollectionConversion";
import type { PluginBundle } from "./PluginBundle";
import type { PluginInstall } from "./PluginInstall";
/**
 * What updating an install to a version would change: for the update dialog.
 */
export type UpdatePreview = {
    install: PluginInstall;
    /**
     * The bundle it runs now.
     */
    from: PluginBundle;
    /**
     * The bundle it would run (downloaded from GitHub if it wasn't stored).
     */
    to: PluginBundle;
    /**
     * Scopes the new version asks for that the install hasn't approved: the update must approve
     * them.
     */
    new_scopes: Array<string>;
    /**
     * Scopes the install has that the new version no longer asks for.
     */
    dropped_scopes: Array<string>;
    /**
     * The new version's `release.breaking` warning.
     */
    breaking: string | null;
    /**
     * Its release notes, when it came from GitHub.
     */
    notes: string | null;
    /**
     * Whether the install's settings fit the new version's settings schema. If they don't,
     * they're kept and flagged, not dropped.
     */
    settings_fit: boolean;
    /**
     * The collections whose rows the update converts with the new version's `migrate` ("N
     * rows will change"), and rows it holds back. Empty when nothing converts. When any has
     * `rows`, the update needs a conversion (`runUpdate` in the app does it).
     */
    conversions: Array<CollectionConversion>;
};
