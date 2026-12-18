import type { ManifestInstruction } from "./ManifestInstruction";
import type { ManifestTool } from "./ManifestTool";
/**
 * The `agent` part of a manifest, normalized.
 */
export type ManifestAgent = {
    /**
     * Tools by name. Agents see them as `<plugin>__<name>`.
     */
    tools?: {
        [key in string]?: ManifestTool;
    };
    /**
     * Lines added to agents' instructions, in order.
     */
    instructions?: Array<ManifestInstruction>;
};
