import type { UpdateReason } from "./UpdateReason";
/**
 * A newer version offered for an install.
 */
export type OfferedVersion = {
    version: string;
    reasons: Array<UpdateReason>;
    /**
     * Stored on the server already. Otherwise updating to it downloads it first.
     */
    stored: boolean;
    /**
     * How many other installs in the workspace run it.
     */
    installs: number;
    /**
     * Its release notes (Markdown), when it came from GitHub.
     */
    notes: string | null;
    published_at: string | null;
};
