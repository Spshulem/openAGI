/**
 * Whether a runner's machine can run a harness, as the runner reports it at register and on
 * check-in. Mirrors `HarnessStatus` in `runner/src/harness/mod.rs`.
 */
export type HarnessStatus = {
    /**
     * `claude`, `codex`, or `acp:<name>`.
     */
    id: string;
    /**
     * Shown in the app, e.g. "Claude Code", "Codex".
     */
    label: string;
    /**
     * The agent's binary was found.
     */
    installed: boolean;
    /**
     * Signed in (or an API key is set), as far as the runner can tell; null when it can't.
     */
    signed_in: boolean | null;
    version: string | null;
    /**
     * Models the person can pick, when the harness reports them.
     */
    models: Array<string>;
    /**
     * What to tell the person when it can't run here ("run `codex login`").
     */
    help: string | null;
};
