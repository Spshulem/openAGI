import type { AuthResponse } from './server-types/AuthResponse';
import type { Unsubscribe } from './types';
/** A signed-in person, as the app needs it. */
export type AuthSession = {
    accessToken: string;
    userId: string;
    email: string | null;
};
export type AuthEvent = 'INITIAL_SESSION' | 'SIGNED_IN' | 'SIGNED_OUT' | 'TOKEN_REFRESHED' | 'USER_UPDATED' | 'PASSWORD_RECOVERY' | 'MFA_CHALLENGE_VERIFIED';
/** Who may create an account on this backend. */
export type SignupStatus = {
    /** Whether sign-up can succeed for anyone. */
    open: boolean;
    /** When open: the email domains it's limited to (empty means any). */
    domains: string[];
};
/** Signing in and out. Failures throw an Error with the server's message. */
export interface AuthApi {
    /** The stored sign-in, if any. */
    session(): Promise<AuthSession | null>;
    /** The signed-in person's id, checked with the server; null when signed out or on failure. */
    currentUserId(): Promise<string | null>;
    /** Sign-ins, sign-outs and token refreshes, as they happen. */
    onChange(cb: (event: AuthEvent, session: AuthSession | null) => void): Unsubscribe;
    signIn(email: string, password: string): Promise<AuthSession>;
    /** Create an account and sign in with it. */
    signUp(email: string, password: string, fullName: string): Promise<AuthSession>;
    signOut(): Promise<void>;
    /** Whether the sign-in screen should offer sign-up, and to which email domains. */
    signupStatus(): Promise<SignupStatus>;
    /** Keep refreshing the stored sign-in in the background (long-running processes). */
    startAutoRefresh(): void;
    /** Adopt an already-authenticated session (used by embedded local-only mode). */
    adoptSession(res: AuthResponse): AuthSession;
}
