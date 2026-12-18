import type { HarnessCredential } from "./HarnessCredential";
import type { HarnessOffer } from "./HarnessOffer";
/**
 * One harness a plugin adds.
 */
export type HarnessDecl = {
    /**
     * The harness id sessions store: `claude`, `codex` or `acp:<id>`.
     */
    id: string;
    /**
     * Shown in the app ("Gemini CLI").
     */
    label: string;
    /**
     * The program: on PATH, or a path. Left out for the driver's own (`claude`, `codex`).
     */
    command?: string;
    /**
     * Its arguments (ACP only).
     */
    args?: Array<string>;
    /**
     * Plain settings for its environment (ACP only): never secrets, which go in `credential`.
     */
    env?: {
        [key in string]?: string;
    };
    /**
     * Models to offer when the agent doesn't list its own.
     */
    models?: Array<string>;
    /**
     * The model for titles and other small jobs.
     */
    small_model?: string;
    offer: HarnessOffer;
    /**
     * How to install it (a command), for where it isn't.
     */
    install?: string;
    /**
     * How to sign in (a command), for where it isn't.
     */
    sign_in?: string;
    /**
     * The secret it needs (ACP only).
     */
    credential?: HarnessCredential;
};
