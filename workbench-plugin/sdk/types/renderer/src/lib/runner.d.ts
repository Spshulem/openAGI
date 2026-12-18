/** True inside the desktop app (agents can run); false in a plain browser and the iOS app. */
export declare const hasRunner: boolean;
/** Keep the desktop app's agent runner signed in as the current user. */
export declare function RunnerBridge(): null;
/** Where your agents run: this computer, or a remote runner of yours (`remote` is set). */
export declare function useRunnerWhere(): import("@tanstack/react-query").UseQueryResult<import("../../../shared/desktop-api").RunnerWhere, Error>;
/** The remote runner running your agents (its name), or null when they run on this computer. */
export declare function useRemoteRunner(): string | null;
/** A GitHub address from what someone typed: a URL, git@ address, or owner/repo. */
export declare function githubUrl(input: string): string | null;
export declare function useLocalConfig(): import("@tanstack/react-query").UseQueryResult<import("../../../shared/desktop-api").LocalConfig, Error>;
/** This computer's copy of a repository, if linked. */
export declare function copyFor(config: {
    repos: Record<string, string>;
} | undefined, repoUrl: string | null | undefined): string | undefined;
/** Steps for linking this computer's copy of a repository, and naming a project's repository. */
export declare function useRepoLink(): {
    choose: () => Promise<{
        path: string;
        origin: string | null;
    } | {
        error: string;
    } | null>;
    link: (path: string, expected: string | null) => Promise<string | undefined>;
    clone: (url: string) => Promise<string | undefined>;
    unlink: (url: string) => Promise<unknown>;
    setItemRepo: (itemId: string, url: string) => Promise<void>;
    /**
     * An item with no repository takes the one just linked. Never rejects: someone who can't
     * edit the item (the Workbench server answers 403) gets a toast, and their copy stays
     * linked on this computer.
     */
    adoptItemRepo: (itemId: string, url: string) => Promise<void>;
};
/** How the clone in progress is going (null until git says). Mount it when the clone starts. */
export declare function useCloneProgress(): {
    percent: number;
    phase: string;
} | null;
/** Live text an agent is typing, broadcast by the owner's runner. */
export declare function useDraft(sessionId: string): string;
