/**
 * One model for every harness's transcript, as the Full transcript tab shows it. Each harness
 * keeps its own log (Claude Code's session JSONL, Codex's rollout file, the event lines the
 * runner writes for ACP agents); a reader turns one stored line into one {@link Entry}, so the
 * view can page through any of them line by line.
 */
export type PlanEntry = {
    content: string;
    status: string;
};
export type Block = {
    type: 'text';
    text: string;
} | {
    type: 'thinking';
    text: string;
}
/** A tool call. `detail` is the one line that says what it's about (a file, a command). */
 | {
    type: 'tool';
    id: string;
    name: string;
    detail: string;
    input: unknown;
}
/** A tool's output, under the call it answers. */
 | {
    type: 'result';
    toolId: string;
    text: string;
    isError: boolean;
} | {
    type: 'plan';
    entries: PlanEntry[];
}
/** A file the agent changed; `oldText` null for a new file. */
 | {
    type: 'diff';
    path: string;
    oldText: string | null;
    newText: string;
}
/** Something about the run itself: an error, an interrupted turn, a permission request. */
 | {
    type: 'notice';
    text: string;
    tone: 'info' | 'error';
};
/** One transcript line as the view shows it; null for lines it skips (bookkeeping). */
export type Entry = {
    role: 'user' | 'assistant';
    blocks: Block[];
    /** A subagent's line (Claude Code's sidechains), shown indented. */
    sidechain: boolean;
} | null;
/** Reads one stored line. Pure: a line always reads the same, wherever it sits. */
export type TranscriptReader = (line: string) => Entry;
/** `{{wb:cwd}}/src/x.ts` reads as `src/x.ts`; Claude Code's session folder as `…`. */
export declare function showPaths(s: string): string;
/** The first line of a tool's subject, shortened. */
export declare function oneLine(v: unknown): string;
/** A tool's input as an object, whatever shape it came in. */
export declare function asRecord(v: unknown): Record<string, unknown>;
/** The file, command or pattern a tool call is about, from the usual argument names. */
export declare function detailOf(input: unknown): string;
export declare function parseJson(line: string): unknown;
