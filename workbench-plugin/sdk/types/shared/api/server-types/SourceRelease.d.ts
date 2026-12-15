/**
 * A plugin's newest release on GitHub.
 */
export type SourceRelease = {
    version: string;
    tag: string;
    /**
     * The release's body (Markdown).
     */
    notes: string | null;
    /**
     * The release's page.
     */
    url: string | null;
    published_at: string | null;
    /**
     * The zip's size in bytes.
     */
    size: number;
};
