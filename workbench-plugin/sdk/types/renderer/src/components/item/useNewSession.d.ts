import type { ReactNode } from 'react';
import type { Pack } from '../../../../shared/packs';
import type { Artifact, Bench, Item } from '../../../../shared/types';
import { type PluginScope, type Ticket } from '../../plugins';
import { type AgentChoice } from '../../lib/harness';
/**
 * Creates an empty "Untitled" session with the pack's default agent and opens it. The first
 * message names it. A provider that isn't ready on this computer (say, no linked repository)
 * asks first; `dialogs` must be rendered for that.
 *
 * Started from a ticket, the session is named after it, the ticket is claimed and linked to it
 * (through the bench's tickets provider), and the agent gets the ticket as its first message.
 */
/** Start from a ticket (claimed, linked, briefed) and/or on a document other than the main page. */
export type StartOpts = {
    ticket?: Pick<Ticket, 'id' | 'title'>;
    target?: Artifact;
    /** The harness and model to run it on; left out, your default (else the bench's). */
    agent?: AgentChoice;
    /** `own`: in its own sandbox rather than the project's (sandboxed runners). */
    sandbox?: 'own';
};
export declare function useNewSession(bench: Bench | undefined, item: Item | undefined, pack: Pack | undefined, artifacts: Artifact[], basePath: string): {
    start: (opts?: StartOpts) => void;
    pending: boolean;
    dialogs: ReactNode[];
    /** What a new session runs on here: your default, or the bench's first harness when it has your default's off. */
    agent: AgentChoice;
    /** The bench, for the harness picker. */
    scope: PluginScope | undefined;
};
