import type { ManagerProvider } from "./ManagerProvider";
/**
 * `GET /me/manager`.
 */
export type MyManager = {
    /**
     * `None`: the built-in Manager.
     */
    provider: ManagerProvider | null;
};
