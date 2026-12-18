/**
 * `GET /plugins/installs/{id}/rollback/preview`: what rolling back restores.
 */
export type RollbackPreview = {
    /**
     * The version it goes back to; null when it can't roll back.
     */
    version: string | null;
    /**
     * Rows the update converted (now, or since as people read them) that rollback restores.
     */
    rows: number;
};
