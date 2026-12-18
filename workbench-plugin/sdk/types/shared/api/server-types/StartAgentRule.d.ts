/**
 * An agent to start on a new project.
 */
export type StartAgentRule = {
    /**
     * The agent: one of the bench's pack's agents (`builder`, `writer`, …).
     */
    agent: string;
    /**
     * The session's title.
     */
    title: string;
    /**
     * Its first message, with `{{item.title}}` and `{{item.ref}}` filled in.
     */
    brief: string;
    /**
     * It leads the project: recorded as the project's lead.
     */
    lead?: boolean;
};
