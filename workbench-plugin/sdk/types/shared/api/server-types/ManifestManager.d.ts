import type { ManagerBuiltinTools } from "./ManagerBuiltinTools";
import type { ManagerSandbox } from "./ManagerSandbox";
/**
 * The `manager` part: the Manager agent's setup.
 */
export type ManifestManager = {
    /**
     * Its instructions, in place of the built-in Manager's. Workbench still adds who it's
     * talking with, today's date and where it works.
     */
    prompt?: string;
    /**
     * The model it runs on; the thread's otherwise.
     */
    model?: string;
    builtin_tools: ManagerBuiltinTools;
    sandbox: ManagerSandbox;
};
