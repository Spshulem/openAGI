/**
 * A tickets provider: an install of a plugin that provides `tickets`.
 */
export type TicketsProvider = {
    install_id: string;
    plugin_id: string;
    plugin_name: string;
};
