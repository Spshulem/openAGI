import type { WorkspaceDriver } from "./WorkspaceDriver";
import type { WorkspaceInstructions } from "./WorkspaceInstructions";
/**
 * The `workspace` part: the runner driver a workspace plugin uses, and how.
 */
export type ManifestWorkspace = {
    driver: WorkspaceDriver;
    /**
     * The driver's options (git: `branch_prefix`).
     */
    options?: Record<string, unknown>;
    instructions?: WorkspaceInstructions;
};
