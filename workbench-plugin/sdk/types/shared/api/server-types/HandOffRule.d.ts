import type { HandOffTo } from "./HandOffTo";
/**
 * A message to another agent when a turn ends.
 */
export type HandOffRule = {
    /**
     * Only turns of this agent; any agent's when left out.
     */
    from?: string;
    to: HandOffTo;
    /**
     * With `{{item.title}}`, `{{item.ref}}`, `{{session.title}}`, `{{session.agent}}` and
     * `{{reply}}` (the finished turn's last reply) filled in.
     */
    message: string;
};
