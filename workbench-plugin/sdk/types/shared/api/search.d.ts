export type SearchMode = 'quick' | 'deep';
export type SearchHitKind = 'project' | 'session' | 'message' | 'transcript' | 'chat' | 'doc' | 'task' | 'plugin';
export type SearchHit = {
    id: string;
    kind: SearchHitKind;
    title: string;
    subtitle: string | null;
    snippet: string | null;
    path: string;
    bench_slug: string | null;
    bench_name: string | null;
    item_ref: string | null;
    source_label: string | null;
    updated_at: string;
    score: number;
};
export type SearchStats = {
    sessions: number;
    transcripts: number;
};
export type SearchResponse = {
    query: string;
    mode: SearchMode;
    hits: SearchHit[];
    searched: SearchStats;
    truncated: boolean;
};
export type SearchApi = {
    query: (q: string, opts?: {
        mode?: SearchMode;
        limit?: number;
    }) => Promise<SearchResponse>;
};
