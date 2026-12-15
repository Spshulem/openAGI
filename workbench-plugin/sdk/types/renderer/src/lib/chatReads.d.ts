/**
 * What you've read of a project's chat since you opened the project, kept on this computer. The
 * server records when you last opened a project (`lastSeenAt`), which doesn't move while you're
 * in it; without this, a reply you just read would stay "new".
 */
/** The newest event you've read: per thread (its first message's id), and in the chat itself. */
export type ChatReads = Record<string, string>;
/** The chat's own entry, next to the threads' ids. */
export declare const CHAT_READ = "chat";
export declare function loadReads(storage: Pick<Storage, 'getItem'> | undefined, itemId: string): ChatReads;
/** Record that `key` was read up to `at`. False when that was known already. */
export declare function saveRead(storage: Pick<Storage, 'getItem' | 'setItem'> | undefined, itemId: string, key: string, at: string): boolean;
/** Seen up to here: your last visit, or what you've read since. Null on a first visit. */
export declare const seenUpTo: (lastSeenAt: string | null, read: string | undefined) => string | null;
/** When the newest of these events happened. */
export declare const newestAt: (events: {
    created_at: string;
}[]) => string | undefined;
