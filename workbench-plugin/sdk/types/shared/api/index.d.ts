/**
 * The app's data layer: everything the desktop app and scripts read from or write to the
 * Workbench server, as typed calls named after what they do. The implementation is ./server.
 *
 * Rules: methods throw an Error with the server's message when a call fails; callers that
 * used to ignore failures catch them. No wire types cross this line.
 */
import type { AuthApi } from './auth';
import type { RealtimeApi } from './realtime';
import type { ProfilesApi } from './profiles';
import type { BenchesApi } from './benches';
import type { FieldsApi } from './fields';
import type { PluginsApi } from './plugins';
import type { ItemsApi } from './items';
import type { PagesApi } from './pages';
import type { SessionsApi } from './sessions';
import type { TicketsApi } from './tickets';
import type { InboxApi } from './inbox';
import type { NoticesApi } from './notices';
import type { EventsApi } from './events';
import type { PersonasApi } from './personas';
import type { RunnersApi } from './runners';
import type { FilesApi } from './files';
import type { SearchApi } from './search';
import type { TranscriptsApi } from './transcripts';
export type Api = {
    auth: AuthApi;
    realtime: RealtimeApi;
    profiles: ProfilesApi;
    benches: BenchesApi;
    /** Bench fields, item values and section entries. */
    fields: FieldsApi;
    /** A bench's built-in plugin switches. */
    plugins: PluginsApi;
    items: ItemsApi;
    pages: PagesApi;
    sessions: SessionsApi;
    /** Tickets, through the bench's tickets provider (the `tickets` capability). */
    tickets: TicketsApi;
    inbox: InboxApi;
    notices: NoticesApi;
    events: EventsApi;
    /** Who agents work or review as (specialists), from plugins. */
    personas: PersonasApi;
    runners: RunnersApi;
    files: FilesApi;
    search: SearchApi;
    /** Agent transcripts on the server. */
    transcripts: TranscriptsApi;
};
export type * from './auth';
export type * from './realtime';
export type * from './profiles';
export type * from './benches';
export type * from './fields';
export type * from './plugins';
export type * from './items';
export type * from './pages';
export type * from './sessions';
export type * from './tickets';
export type * from './inbox';
export type * from './notices';
export type * from './events';
export type * from './personas';
export type * from './runners';
export type * from './files';
export type * from './search';
export * from './transcripts';
export type * from './types';
