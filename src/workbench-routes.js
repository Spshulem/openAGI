// Auth-gated HTTP routes for the Workbench integration.
// Mounted behind OpenAGI's shared Origin + Bearer/Cookie/Owner-Proxy gate in
// src/hosted-interface.js (NEVER added to isPublicRoute).
//
// Lets the local Workbench desktop plugin push a fresh short-lived Supabase
// access token (no refresh token!) to OpenAGI so both the local worker and
// paired main hub can read & act in Workbench immediately with zero password
// prompt and zero refresh-token rotation conflicts.

import { WorkbenchError } from "./integrations/workbench-client.js";
import { registerWorkbenchTools } from "./integrations/workbench.js";

export function createWorkbenchRoute({ runtime, client }) {
  return async function workbenchRoute(method, pathname, readBody) {
    if (!pathname.startsWith("/integrations/workbench/")) return null;
    try {
      if (method === "GET" && pathname === "/integrations/workbench/status") {
        return { status: 200, body: client.status() };
      }
      if (method === "POST" && pathname === "/integrations/workbench/auth") {
        const body = await readBody();
        const status = client.saveLiveAuth({
          transport: body?.transport ?? null,
          url: body?.url,
          anonKey: body?.anonKey ?? body?.key,
          accessToken: body?.accessToken,
          userId: body?.userId ?? null,
          email: body?.email ?? null,
          expiresAt: body?.expiresAt ?? null
        });
        if (status.configured) registerWorkbenchTools(runtime, client);
        // Trigger a non-blocking fleet refresh only when the supervisor loop is actively running.
        if (runtime?.fleetSupervisor?.timer && typeof runtime.fleetSupervisor.tick === "function") {
          Promise.resolve().then(() => runtime.fleetSupervisor.tick("workbench-auth")).catch(() => {});
        }
        return { status: 200, body: status };
      }
      if (method === "POST" && pathname === "/integrations/workbench/disconnect") {
        const status = client.clearLiveAuth();
        return { status: 200, body: status };
      }
      return { status: 404, body: { error: "Unknown Workbench route." } };
    } catch (err) {
      return {
        status: err instanceof WorkbenchError ? err.status : 400,
        body: { error: err?.message || "Workbench route error." }
      };
    }
  };
}
