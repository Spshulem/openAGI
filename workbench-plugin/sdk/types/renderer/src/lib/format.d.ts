export declare function timeAgo(iso: string | null | undefined): string;
export declare function clock(iso: string): string;
export declare function dayLabel(iso: string): string;
export declare const plural: (n: number, word: string) => string;
/** "mcp__manager__create_item" → "create item"; other connectors keep their server's name. */
export declare function toolName(name: string): string;
