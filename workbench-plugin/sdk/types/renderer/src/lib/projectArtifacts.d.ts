/**
 * What the Details panel's Tickets and Artifacts sections list, as data: the open tickets in the
 * order they're shown, and the project's artifacts sorted into the spec, folders of files by kind
 * ("Screenshots"), other pages and links. Pure, so it's tested without a screen.
 */
import type { Artifact } from '../../../shared/types';
/** The tickets still open, most active first; the newest first among equals. */
export declare function openTickets<T extends {
    status: string;
    number: number | null;
}>(tickets: readonly T[]): T[];
/** The kinds files are grouped by, in the order their folders show. */
export declare const FILE_GROUPS: readonly [{
    readonly id: "screenshots";
    readonly label: "Screenshots";
}, {
    readonly id: "recordings";
    readonly label: "Recordings";
}, {
    readonly id: "documents";
    readonly label: "Documents";
}, {
    readonly id: "other";
    readonly label: "Other files";
}];
export type FileGroup = (typeof FILE_GROUPS)[number]['id'];
/** Which folder an uploaded file goes in, from its type (or its name when there's no type). */
export declare function fileGroupOf(a: Pick<Artifact, 'title' | 'meta'>): FileGroup;
/**
 * Whether the spec has anything in it yet. A project starts with the pack's template as v1; it
 * shows under Artifacts once someone (or an agent) has written it.
 */
export declare function specWritten(spec: Pick<Artifact, 'version'> | undefined): boolean;
export type ArtifactRows = {
    spec: Artifact | null;
    /** Files grouped by kind: a folder when the kind has two or more, else in `files`. */
    folders: {
        id: FileGroup;
        label: string;
        files: Artifact[];
    }[];
    /** Files alone in their kind, shown as themselves. */
    files: Artifact[];
    /** Other pages, assets, pull requests… anything that isn't a file or a link. */
    pages: Artifact[];
    links: Artifact[];
};
/** The project's artifacts sorted into what the Artifacts section shows. */
export declare function artifactRows(artifacts: readonly Artifact[]): ArtifactRows;
/** Every file and link on the project, for the "All files" tab (the spec and tickets aside). */
export declare function allFiles(artifacts: readonly Artifact[]): Artifact[];
