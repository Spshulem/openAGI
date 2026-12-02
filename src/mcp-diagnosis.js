// Why an MCP lookup came back empty, in words the agent can repeat.
//
// MCP connections belong to one OpenAGI runtime. A paired Mac keeps its own
// companion runtime with its own MCP registry and OAuth cache, while chats
// from the phone run on the main. So "connected" in one dashboard says
// nothing about another runtime. When a chat asks for a server or tool and
// finds nothing, an empty list sends the agent (and the owner) into another
// OAuth attempt. This module turns the registry's state into an explanation
// and the next step instead.
//
// The output never carries tokens, auth URLs, or tool results: only names,
// states and the error text the dashboard already shows.

const MAX_ERROR_CHARS = 240;

export function boundedError(value) {
  if (value == null) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS - 1)}…` : text;
}

/// One state for a registered server, most specific first.
export function mcpServerState(status) {
  if (!status?.registered) return "not_registered";
  if (status.enabled === false) return "disabled";
  if (status.connected) return status.toolCount > 0 ? "connected" : "connected_no_tools";
  if (status.connecting) return "connecting";
  if (status.auth === "oauth" && status.authenticated === false) return "not_authorized";
  if (status.auth === "oauth") return "authorized_not_connected";
  return "not_connected";
}

function runtimeLabel(host) {
  if (host?.role === "node") return `this computer (a node paired to the main at ${host.main ?? "its main"})`;
  if (host?.role === "main") return "this main";
  return "this OpenAGI runtime";
}

// Same sentence wherever the mismatch can be the cause.
function otherRuntimeNote(host) {
  const base = "MCP connections and their logins are kept per OpenAGI runtime and are never copied between computers. "
    + "A server shown as connected in another OpenAGI dashboard (for example a paired Mac's local dashboard at 127.0.0.1) "
    + "belongs to that computer, and chats that run here cannot use it.";
  if (host?.role === "node") {
    return `${base} This computer is a node: chats from the phone and other devices run on the main at ${host.main ?? "its main"}, not here.`;
  }
  return base;
}

const OAUTH_CALLBACK_NOTE = "OAuth for an MCP server returns to a 127.0.0.1 callback on the computer that started it. "
  + "Finish it in a browser on that computer, or tunnel OPENAGI_OAUTH_CALLBACK_PORT to it. "
  + "A phone browser cannot complete it, and the attempt times out after 5 minutes.";

/// What the owner must do to finish an OAuth login started on this runtime.
export function oauthLoginNote(host) {
  const here = runtimeLabel(host);
  return `This server needs an OAuth login on ${here}. The authorization link appears in ${here === "this main" ? "the main's" : "this runtime's"} dashboard MCP tab. ${OAUTH_CALLBACK_NOTE} A login made on another computer does not apply here.`;
}

/// Build the diagnosis returned with an empty list_mcp_tools result.
///   query    – the server name the caller asked for (may be null)
///   tool     – the tool name the caller asked for (may be null)
///   status   – McpRegistry.describeServer(query) (null when no server asked)
///   servers  – McpRegistry.listServers() summaries
///   host     – McpRegistry.hostContext()
export function explainEmptyMcpLookup({ query = null, tool = null, status = null, servers = [], host = null } = {}) {
  const here = runtimeLabel(host);
  const registered = servers.map((server) => ({
    name: server.name,
    connected: Boolean(server.connected),
    toolCount: Array.isArray(server.tools) ? server.tools.length : 0
  }));
  const base = {
    runtime: { role: host?.role ?? "standalone", ...(host?.main ? { main: host.main } : {}) },
    registeredServers: registered
  };

  if (query && status) {
    const state = mcpServerState(status);
    const name = status.name ?? query;
    const server = status.registered
      ? {
        name,
        state,
        transport: status.transport,
        auth: status.auth,
        connected: Boolean(status.connected),
        authenticated: status.authenticated ?? null,
        toolCount: status.toolCount ?? 0,
        ...(status.endpointHost ? { endpointHost: status.endpointHost } : {}),
        ...(status.lastError ? { lastError: status.lastError } : {})
      }
      : { name, state };
    let explanation;
    let remediation;
    switch (state) {
      case "not_registered":
        explanation = `No MCP server named "${query}" is registered on ${here}. ${otherRuntimeNote(host)}`;
        remediation = `Register and authorize "${query}" on ${here} (connect_catalog_mcp or register_mcp_server, then connect_mcp_server). Do not copy credentials from another computer.`;
        break;
      case "disabled":
        explanation = `"${name}" is registered on ${here} but disabled.`;
        remediation = `Enable "${name}" in the MCP settings on ${here}, then connect it.`;
        break;
      case "not_authorized":
        explanation = `"${name}" is registered on ${here} but has no OAuth login here, so it exposes no tools to chats on ${here}. ${otherRuntimeNote(host)}`;
        remediation = `Authorize "${name}" on ${here}: start connect_mcp_server only when the owner can open the authorization link in a browser on ${here}'s host. ${OAUTH_CALLBACK_NOTE} Do not start another authorization from the phone.`;
        break;
      case "authorized_not_connected":
        explanation = `"${name}" has an OAuth login on ${here} but is not connected${status.lastError ? ` (last error: ${status.lastError})` : ""}.`;
        remediation = `Reconnect "${name}" with connect_mcp_server. The saved login is reused, so no new authorization is needed.`;
        break;
      case "connecting":
        explanation = `"${name}" is connecting on ${here}; its tools appear when the handshake finishes.`;
        remediation = "Check list_mcp_tools again shortly. Do not start another connection while this one is in progress.";
        break;
      case "connected_no_tools":
        explanation = `"${name}" is connected on ${here} but advertised no tools.`;
        remediation = `Check the server's own account or permissions; reconnect "${name}" to refresh its tool list.`;
        break;
      case "connected":
        explanation = `"${name}" is connected on ${here} with ${status.toolCount} tool(s), but none is named "${tool}".`;
        remediation = `Use one of the listed tool names with run_mcp_tool { server: "${name}", tool }.`;
        server.tools = (status.toolNames ?? []).slice(0, 40);
        break;
      default:
        explanation = `"${name}" is registered on ${here} but not connected${status.lastError ? ` (last error: ${status.lastError})` : ""}.`;
        remediation = `Reconnect "${name}" with connect_mcp_server.`;
    }
    return { ...base, server, explanation, remediation };
  }

  const subject = tool ? `tool "${tool}"` : "matching MCP tool";
  return {
    ...base,
    explanation: `No ${subject} is available on ${here}. ${otherRuntimeNote(host)}`,
    remediation: "Call list_mcp_tools { server } with one of the registered server names to see that server's state."
  };
}

/// Message for a tool call that cannot run because its server is unavailable
/// here. Used instead of letting a chat tool call start an interactive OAuth.
export function unavailableCallMessage({ status, host, error }) {
  const state = mcpServerState(status);
  const here = runtimeLabel(host);
  const name = status?.name ?? "the MCP server";
  if (state === "not_registered") {
    return `MCP server "${name}" is not registered on ${here}. ${otherRuntimeNote(host)}`;
  }
  if (state === "not_authorized") {
    return `MCP server "${name}" is not authorized on ${here}, so the tool was not called. ${otherRuntimeNote(host)} ${OAUTH_CALLBACK_NOTE}`;
  }
  const reason = boundedError(error?.message ?? status?.lastError);
  return `MCP server "${name}" is not connected on ${here}${reason ? ` (${reason})` : ""}, so the tool was not called. Reconnect it with connect_mcp_server.`;
}
