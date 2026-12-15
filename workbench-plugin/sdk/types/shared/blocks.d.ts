/**
 * Block documents: a page as BlockNote blocks, each with a stable id. Pure helpers shared by the
 * app and the runner; markdown conversion needs BlockNote itself (the editor, or the server util
 * in the main process).
 */
/** A BlockNote block, loosely typed: we only rely on id, type, props.level and the text. */
export type Block = {
    id: string;
    type: string;
    props?: Record<string, unknown>;
    content?: unknown;
    children?: Block[];
};
export type BlockNoteKind = 'claim' | 'outcome' | 'comment' | 'suggestion';
export type BlockNote = {
    id: string;
    artifact_id: string;
    item_id: string;
    block_id: string;
    kind: BlockNoteKind;
    session_id: string | null;
    author_id: string;
    author_type: 'user' | 'agent';
    body: {
        text?: string;
        excerpt?: string;
        section?: string;
        section_id?: string;
        summary?: string;
        branch?: string;
        commits?: number;
        op?: 'replace' | 'insert_after' | 'delete';
        markdown?: string;
        before?: string;
        why?: string;
    };
    status: 'open' | 'resolved' | 'accepted' | 'declined' | 'released';
    decided_by: string | null;
    created_at: string;
    updated_at: string;
};
/** Plain text of a block's inline content (and its children's). */
export declare function blockText(b: Block): string;
/** For each top-level block, the headings it sits under, innermost first (the title excluded). */
export declare function sectionsOf(blocks: Block[]): Map<string, Block[]>;
/** Who owns a block: the nearest heading above it with an owner, else the fallback. */
export declare function ownerOf(blockId: string, blocks: Block[], owners: Record<string, string>, fallback: string): string;
/** The innermost section heading of a block (or the block itself, for a heading). */
export declare function sectionHeading(blockId: string, blocks: Block[]): Block | null;
/** A block as text with its keys sorted: the database reorders keys, so compare this. */
export declare function canon(v: unknown): string;
/** Top-level block ids added, edited or removed between two versions. */
export declare function changedBlocks(before: Block[], after: Block[]): string[];
/**
 * What a change touched, for save_blocks: the changed ids, the section headings over them, and
 * those sections' titles. Removed blocks are looked up in the old version.
 */
export declare function changeSummary(before: Block[], after: Block[]): {
    changed: string[];
    sections: string[];
    names: string[];
};
/**
 * Three-way merge at block level: my changes since base, applied onto theirs. A block both sides
 * edited takes mine. New blocks of mine go after the block before them in my version.
 */
export declare function mergeBlocks(base: Block[], mine: Block[], theirs: Block[]): Block[];
/** A short id agents can type: the first 8 characters. */
export declare const shortId: (id: string) => string;
/** Find a block by full or short id. */
export declare function findBlock(blocks: Block[], ref: string): Block | undefined;
