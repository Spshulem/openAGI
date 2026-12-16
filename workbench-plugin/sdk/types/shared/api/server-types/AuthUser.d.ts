/**
 * The signed-in user. Add it as a handler argument to require a valid bearer token.
 */
export type AuthUser = {
    id: string;
    email: string;
};
