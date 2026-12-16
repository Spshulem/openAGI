import type { HarnessDecl } from "./HarnessDecl";
import type { HarnessDriver } from "./HarnessDriver";
/**
 * The `harness` part.
 */
export type ManifestHarness = {
    driver: HarnessDriver;
    harnesses: Array<HarnessDecl>;
    /**
     * ACP only: the agents in each runner's own config (`acp_agents`) are this plugin's too.
     */
    runner_agents?: boolean;
};
