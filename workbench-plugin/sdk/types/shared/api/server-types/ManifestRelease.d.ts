export type ManifestRelease = {
    /**
     * Release notes in the zip (`CHANGELOG.md`).
     */
    notes?: string;
    /**
     * What breaks in this version, shown in red when updating.
     */
    breaking?: string;
};
