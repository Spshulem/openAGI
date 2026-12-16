import type { WorkspaceDriver } from "./WorkspaceDriver";
import type { WorkspaceInstructions } from "./WorkspaceInstructions";
/**
 * A plugin that can be a bench's workspace provider (docs/workspace.md): the runner driver it
 * does the work with, from its manifest's `workspace` part.
 */
export type BenchWorkspace = {
    plugin_id: string;
    version: string;
    driver: WorkspaceDriver;
    /**
     * The driver's options (git: `branch_prefix`).
     */
    options?: Record<string, unknown>;
    instructions?: WorkspaceInstructions;
};
