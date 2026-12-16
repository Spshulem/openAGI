import type { Artifact, Bench, Item, Profile, Session } from '../../../shared/types';
import type { Pack } from '../../../shared/packs';
import type { StartOpts } from '../components/item/useNewSession';
import type { ChatReads } from './chatReads';
export type ItemContext = {
    bench: Bench;
    pack: Pack;
    item: Item;
    artifacts: Artifact[];
    sessions: Session[];
    /** Whether `artifacts` and `sessions` have loaded (until then they're empty). */
    loaded: boolean;
    people: Map<string, Profile>;
    basePath: string;
    lastSeenAt: string | null;
    /** What you've read of the chat and its threads since (lib/chatReads.ts). */
    reads: ChatReads;
    /** Start a session as you (from a task: claimed, linked, briefed) and open it. */
    startSession: (opts?: StartOpts) => void;
    /** Pick the harness and model, then start a session. */
    startSessionOn: () => void;
    /** Start the pack's lead agent on this project; absent when it has one or can't start here. */
    startLead?: () => void;
    /** Upload files to the project; each lists as an artifact. */
    upload: (files: File[]) => Promise<void>;
    /** Ask for a link to add to the project. */
    addLink: () => void;
};
export declare function useItemContext(): ItemContext;
