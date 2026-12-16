import type { AuthUser } from "./AuthUser";
import type { Profile } from "./Profile";
export type AuthResponse = {
    /**
     * Send as `Authorization: Bearer <token>`, and to the WebSocket.
     */
    token: string;
    expires_at: string;
    user: AuthUser;
    profile: Profile | null;
};
