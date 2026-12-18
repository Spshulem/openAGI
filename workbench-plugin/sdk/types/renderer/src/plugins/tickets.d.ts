/**
 * The `tickets` capability in the app (docs/plugin-system.md, "The tickets capability"): a bench
 * has tickets when a plugin provides them there (`Bench.tickets`: the `tickets` plugin, or one
 * standing in for it), and the server hands each call to that plugin. Core screens (the session
 * header, the bench sidebar, starting a session on a ticket) read tickets with `useTickets` and
 * `useTicketStatuses` (`@/lib/tickets`) and `api.tickets`, never a provider's own data, so a bench
 * without a provider shows none and Linear could stand in.
 */
import type { PluginScope } from './sdk/types';
/** The plugin providing the bench's tickets, or null when it has none (or it's loading). */
export declare function ticketsProvider(scope: PluginScope | null | undefined): string | null;
