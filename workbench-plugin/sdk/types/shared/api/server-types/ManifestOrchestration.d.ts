import type { HandOffRule } from "./HandOffRule";
import type { StartAgentRule } from "./StartAgentRule";
/**
 * The `orchestration` part.
 */
export type ManifestOrchestration = {
    item_created?: Array<StartAgentRule>;
    turn_finished?: Array<HandOffRule>;
};
