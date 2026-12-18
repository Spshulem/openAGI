/**
 * One comparable key for a git remote, so different spellings of the same repo match:
 * git@github.com:Acme/App.git, https://github.com/acme/app and ssh://git@github.com/acme/app
 * all become "github.com/acme/app". Local paths (file remotes) are kept as written.
 */
export declare function repoKey(url: string): string;
/** "acme/app" for display; the full key when it isn't host/owner/name. */
export declare function repoLabel(url: string): string;
export declare function sameRepo(a: string, b: string): boolean;
/** How far a clone has got: `percent` of the whole job (roughly), and what it's doing now. */
export type CloneProgress = {
    percent: number;
    phase: string;
};
/** Read one line of `git clone --progress` output; null for lines that say nothing new. */
export declare function parseCloneProgress(line: string): CloneProgress | null;
