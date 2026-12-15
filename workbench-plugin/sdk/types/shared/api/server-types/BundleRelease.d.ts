/**
 * The GitHub release a bundle was downloaded from.
 */
export type BundleRelease = {
    /**
     * `owner/repo`.
     */
    repo: string;
    tag: string;
    /**
     * The release's notes (its body, Markdown).
     */
    notes: string | null;
    /**
     * The release's page on GitHub.
     */
    url: string | null;
};
