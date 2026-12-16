import type { Persona } from '../types';
/**
 * Personas: who agents work or review as (specialists), from the plugin that keeps them
 * (Review team). Read-only here; the plugin edits them.
 */
export interface PersonasApi {
    /** Every persona, oldest first. */
    list(): Promise<Persona[]>;
    /** A persona by id; null when there's none. */
    get(id: string): Promise<Persona | null>;
    /** The persona with this name (any case); null when there's none. */
    findByName(name: string): Promise<Persona | null>;
}
