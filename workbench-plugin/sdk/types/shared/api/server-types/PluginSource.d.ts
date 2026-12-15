import type { SourceRelease } from "./SourceRelease";
import type { SourceTagStyle } from "./SourceTagStyle";
/**
 * A GitHub repo a plugin comes from (a `plugin_sources` row).
 */
export type PluginSource = {
    id: string;
    /**
     * `owner/repo`.
     */
    repo: string;
    /**
     * `https://github.com/owner/repo`.
     */
    url: string;
    plugin_id: string;
    tag_style: SourceTagStyle;
    /**
     * Whether `[plugins] plugin_sources` still allows the repo. When it doesn't, it isn't
     * checked or downloaded from.
     */
    allowed: boolean;
    /**
     * When it was last checked; null before the first check.
     */
    checked_at: string | null;
    /**
     * Why the last check failed; null when it worked.
     */
    check_error: string | null;
    /**
     * The newest release found; null when there's none.
     */
    latest: SourceRelease | null;
    added_by: string | null;
    added_at: string;
};
