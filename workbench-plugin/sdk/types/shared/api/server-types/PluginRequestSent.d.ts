/**
 * What `POST /plugins/requests` returns.
 */
export type PluginRequestSent = {
    /**
     * Shared by every admin's copy (`PluginRequestBody.request_id`).
     */
    request_id: string;
    /**
     * The admins it went to.
     */
    admins: Array<string>;
};
