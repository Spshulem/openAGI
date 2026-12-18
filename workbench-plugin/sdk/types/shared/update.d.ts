/** Where the app's self-update stands, for the restart prompt and Settings. */
export type UpdateState = {
    status: 'idle' | 'checking' | 'current' | 'downloading' | 'ready' | 'unavailable' | 'error';
    /** The running version. */
    current: string;
    /** The version being downloaded or ready to install. */
    next?: string;
    percent?: number;
    checkedAt?: number;
    error?: string;
};
