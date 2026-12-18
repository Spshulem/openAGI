/** How people name a project or ticket out loud: BLD-14, and BLD-14-T3 for its third ticket. */
export declare const itemRef: (bench: {
    key?: string | null;
} | null | undefined, number: number) => string;
export declare const ticketRef: (bench: {
    key?: string | null;
} | null | undefined, item: number, ticket: number) => string;
/** "bld-14", "BLD-14-T3", "BLD 14" → its parts; null if it isn't one. */
export declare function parseRef(text: string): {
    key: string;
    item: number;
    ticket?: number;
} | null;
