import type { Unsubscribe } from './types';
/**
 * Agent transcripts kept on the Workbench server (docs/workbench-server.md, "Agent sessions:
 * transcripts live on the server"): the Claude Agent SDK's JSONL for a session, line for line,
 * with this machine's paths swapped for `{{wb:cwd}}` / `{{wb:session_dir}}`, plus its side files
 * (`tool-results/…`, `subagents/…`).
 */
/** Lines `from_line .. from_line + lines.length` of a transcript, and how many it has in all. */
export type TranscriptLines = {
    from_line: number;
    lines: string[];
    total: number;
};
/** New lines as the runner holding the session appends them. */
export type TranscriptLiveLines = {
    from_line: number;
    lines: string[];
};
/** A side file, `path` relative to the session's folder (`tool-results/abc.txt`). */
export type TranscriptSideFile = {
    path: string;
    size: number;
};
/** One secret pattern the server redacts; the runner applies the same before it uploads. */
export type RedactionRule = {
    name: string;
    pattern: string;
    replacement: string;
};
/**
 * A session of yours on Claude Code with an SDK transcript id, and how many lines the server
 * has of it.
 */
export type TranscriptOwnedSession = {
    id: string;
    sdk_session_id: string;
    transcript_lines: number;
};
/**
 * An append the server refused because it doesn't continue the transcript: a gap, or lines
 * that differ from what's stored. `expected` is the server's line count: resend from there.
 */
export declare class TranscriptGapError extends Error {
    readonly expected: number;
    constructor(expected: number, message?: string);
}
/**
 * Someone else holds the session's run lease (or you don't own it): 403. Stop uploading until
 * this machine holds the lease again.
 */
export declare class TranscriptNotWriterError extends Error {
    constructor(message?: string);
}
export interface TranscriptsApi {
    /** How many lines the server has of a session's transcript. */
    count(sessionId: string): Promise<number>;
    /**
     * A page of lines ending before line `before` (default: the end), at most `limit` (default
     * 500, at most 5000). Page back with `before: page.from_line` until `from_line` is 0.
     */
    page(sessionId: string, o?: {
        before?: number;
        limit?: number;
    }): Promise<TranscriptLines>;
    /**
     * Lines `from ..` to the end, in pages (for a runner picking a session up). Calls `onLines`
     * for each page in order.
     */
    readFrom(sessionId: string, from: number, onLines: (fromLine: number, lines: string[]) => void | Promise<void>): Promise<number>;
    /**
     * Append whole lines at `fromLine` (which must equal the server's count, or replay lines it
     * already has). Over the live connection when it's up, by HTTP otherwise. Throws
     * TranscriptGapError (resend from `expected`) or TranscriptNotWriterError. Returns the
     * server's new count.
     */
    append(sessionId: string, fromLine: number, lines: string[], harness?: string): Promise<number>;
    /** The session's side files. */
    listFiles(sessionId: string): Promise<TranscriptSideFile[]>;
    getFile(sessionId: string, path: string): Promise<Uint8Array>;
    /** Upload (or replace) a side file. Same writer rule as `append`. */
    putFile(sessionId: string, path: string, body: Uint8Array): Promise<void>;
    /** The secret patterns the server redacts, so the runner sends lines already redacted. */
    redactionPatterns(): Promise<RedactionRule[]>;
    /**
     * Your sessions on `harness` with the harness's own session id, with the server's line count
     * for each (the runner's `owned_transcripts`).
     */
    listOwned(ownerId: string, harness: string): Promise<TranscriptOwnedSession[]>;
    /** New lines as they're appended (topic `transcript:<session>`). */
    onLines(sessionId: string, cb: (lines: TranscriptLiveLines) => void): Unsubscribe;
}
