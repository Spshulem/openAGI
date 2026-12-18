import type { Session } from '../../../shared/types';
/**
 * Stop a session's running turn, from any surface (ENG-11562); the caller is its owner. The
 * desktop app asks its own runner when the turn is yours to run (no teammate's app holds it);
 * otherwise (a browser, the iOS app, or a teammate's app running it) the server relays the stop
 * to whichever runner runs it. Either way that runner says "Stopped by owner." in the session.
 */
export declare function stopSession(s: Pick<Session, 'id' | 'owner_id' | 'run_by'>): Promise<void>;
