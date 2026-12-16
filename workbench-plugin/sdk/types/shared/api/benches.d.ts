import type { BenchColor } from '../benchColors';
import type { FieldDef } from '../fields';
import type { Bench } from '../types';
import type { BenchMember } from './server-types/BenchMember';
/** What create_bench needs. */
export type NewBenchArgs = {
    name: string;
    key: string;
    icon: string;
    /** The pack template id. */
    pack: string;
    repoUrl: string | null;
    /** Left out (or null), the server picks the color the fewest benches have. */
    color?: BenchColor | null;
    /** The fields it starts with. Left out: the pack's defaults; `[]`: only the core. */
    fields?: FieldDef[];
    /** What its items are called; left out: the pack's noun. */
    itemNoun?: string;
    itemNounPlural?: string;
};
/** What update_bench changes; null leaves a field as it is. */
export type BenchChange = {
    name: string | null;
    key: string | null;
    icon: string | null;
    repoUrl: string | null;
    /** The bench's avatar color. */
    color?: BenchColor | null;
    /**
     * The harness new sessions run on (Workbench server only). Changing it without
     * `defaultModel` clears the model.
     */
    defaultHarness?: string | null;
    /** The model they run with: a name, or `''` for the harness's default (null leaves it). */
    defaultModel?: string | null;
    /** What its items are called; `''` goes back to the pack's (and clears the plural). */
    itemNoun?: string;
    /** The plural; `''` for the singular + "s". */
    itemNounPlural?: string;
};
/** Benches. */
export interface BenchesApi {
    /** Benches that aren't archived, in their set order. */
    list(): Promise<Bench[]>;
    /**
     * Who's on a bench, with their roles (no order). People fields and item members take only
     * them.
     */
    listMembers(benchId: string): Promise<BenchMember[]>;
    /** Make a bench from a pack template (rpc create_bench); returns the new bench. */
    create(args: NewBenchArgs): Promise<Bench>;
    /**
     * Change a bench's name, key, icon, color or repository (rpc update_bench); null leaves one
     * as is.
     */
    update(benchId: string, change: BenchChange): Promise<void>;
    /** A bench, every column. Throws when not found. */
    get(id: string): Promise<Bench>;
    /** One bench by its slug ('build', 'sales'…), every column. Throws when not found. */
    getBySlug(slug: string): Promise<Bench>;
    /** Add a user to a bench (`POST /benches/:id/members`). */
    addMember(benchId: string, userId: string, role?: 'admin' | 'member'): Promise<void>;
    /** Remove a user from a bench (`DELETE /benches/:id/members/:userId`). */
    removeMember(benchId: string, userId: string): Promise<void>;
}
