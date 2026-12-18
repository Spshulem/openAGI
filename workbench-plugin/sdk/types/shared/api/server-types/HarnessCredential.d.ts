/**
 * The secret an ACP agent needs, filled in from the runner's credential store
 * (`workbench-runner credentials add acp:<id>`).
 */
export type HarnessCredential = {
    /**
     * The environment variable the agent reads it from (`GEMINI_API_KEY`).
     */
    env: string;
    /**
     * What it is, for help text ("Gemini API key").
     */
    label: string;
};
