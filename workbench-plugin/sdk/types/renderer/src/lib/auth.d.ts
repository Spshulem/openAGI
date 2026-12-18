import type { AuthSession } from '../../../shared/api';
export type AuthState = {
    session: AuthSession | null;
    loading: boolean;
    userId: string | null;
};
export declare const AuthContext: import("react").Context<AuthState>;
export declare function useAuth(): AuthState;
export declare function useMe(): string;
