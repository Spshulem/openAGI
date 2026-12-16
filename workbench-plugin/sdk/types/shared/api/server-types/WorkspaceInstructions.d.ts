/**
 * What a workspace plugin tells agents about saving work, in place of the driver's wording.
 * Each is optional; the driver's own text is used for the rest.
 */
export type WorkspaceInstructions = {
    /**
     * The lead's paragraph on building and merging. `{build}` is replaced by `build_tickets`
     * or `build`, and `{item}` and `{page}` by the bench's noun and its page's name.
     */
    lead?: string;
    /**
     * How the lead gets the work built on a bench with tickets.
     */
    build_tickets?: string;
    /**
     * How the lead gets the work built on a bench without tickets.
     */
    build?: string;
    /**
     * What "done" means for a project the session leads, after "the work is done".
     */
    lead_done?: string;
    /**
     * How the session's own ticket gets done.
     */
    ticket_done?: string;
    /**
     * `complete_task`'s note on tickets done on their own.
     */
    ticket_auto_done?: string;
    /**
     * `take_task`'s end.
     */
    take_done?: string;
};
