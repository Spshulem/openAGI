// Which paired computer the owner means by "this Mac": the device their
// message came from. An owner request that a Mac relays to the main carries
// that Mac's node id on its principal (ownerPrincipal("owner", nodeId)); a
// request typed on the main itself has none and means the main. With several
// ready computers and no name, the origin decides; without an origin, the
// owner is asked to pick one by name, never given an opaque guess.
const THIS_DEVICE = /^(?:this|my|the current)\s+(?:mac|macbook|computer|machine|laptop|device|desktop)$/i;

export function isThisDeviceSelector(value) {
  return typeof value === "string" && THIS_DEVICE.test(value.trim());
}

function readyFor(entry, capabilityId) {
  return entry?.capabilities?.some?.((capability) => capability.id === capabilityId && capability.ready);
}

// A phone or glasses relays the owner's words but is not a computer. Voice
// carries a node id only from a phone or glasses (the Mac's own voice hotkey
// has none). Any other sending device (a Mac's owner proxy) is a computer.
const NOT_A_COMPUTER = new Set(["phone", "g2", "voice"]);
function originIsComputer(owner) {
  return !NOT_A_COMPUTER.has(owner?.via);
}

// facade: runtime.nodeCapabilities (list/resolve). context: the tool call's
// context (its __owner principal names the sending device).
// Returns { node, via: "named" | "origin" | "only" } or throws with a reason
// that names the ready computers.
export function resolveSourceNode(facade, capabilityId, { selector = null, context = null } = {}) {
  const entries = facade?.list?.(capabilityId) ?? [];
  const ready = entries.filter((entry) => readyFor(entry, capabilityId));
  const raw = typeof selector === "string" ? selector.trim() : "";
  const wantsThisDevice = !raw || isThisDeviceSelector(raw);
  const originId = typeof context?.__owner?.nodeId === "string" && context.__owner.nodeId ? context.__owner.nodeId : null;
  const describe = describeNodes;

  if (raw && !wantsThisDevice) {
    const named = facade?.resolve?.(capabilityId, { nodeId: raw, nodeName: raw }) ?? null;
    if (named) return { node: named, via: "named" };
    throw new Error(`No ready computer matches "${raw.slice(0, 80)}". Ready: ${describe(ready) || "none"}.`);
  }
  if (wantsThisDevice) {
    // The owner's own device: the Mac that relayed this message, or the main
    // when the message was typed on the main.
    const origin = originId
      ? ready.find((entry) => entry.nodeId === originId)
      : ready.find((entry) => entry.local === true);
    if (origin) return { node: origin, via: "origin" };
    if (originId && entries.some((entry) => entry.nodeId === originId)) {
      throw new Error(`The computer this message came from (${entries.find((e) => e.nodeId === originId)?.name || originId}) is paired but not ready for ${capabilityId}. Ready: ${describe(ready) || "none"}.`);
    }
    // The sending computer is known but not in the list at all: offline
    // (the broker drops stale advertisements) or not offering this
    // capability. Another ready computer is not "this Mac": say so. A phone
    // or glasses has no "this computer" of its own, so those still fall back
    // to the only ready one.
    if (originId && originIsComputer(context.__owner)) {
      const known = facade?.describe?.(originId) ?? null;
      const label = known?.name && known.name !== originId ? `${known.name} (${originId})` : originId;
      const why = known && known.online === false ? "offline" : `not offering ${capabilityId}`;
      throw new Error(`The computer this message came from (${label}) is ${why}. Ready: ${describe(ready) || "none"}; name one of them to use it instead.`);
    }
  }
  if (ready.length === 1) return { node: ready[0], via: "only" };
  if (!ready.length) throw new Error(`No paired computer is ready for ${capabilityId}.`);
  // Callers that can tell the candidates apart (the one that has a path)
  // read error.candidates; everyone else shows the message.
  const error = new Error(`More than one computer is ready (${describe(ready)}) and this message's device is not one of them; name the computer to use.`);
  error.code = "AMBIGUOUS_SOURCE";
  error.candidates = ready;
  throw error;
}

// "Spencers-MacBook-Pro-3.local (node-1)": the name the owner knows, and the
// id only when the node has no other name. Never "unnamed".
export function describeNodes(list) {
  return list.map((entry) => (entry.name && entry.name !== entry.nodeId ? `${entry.name} (${entry.nodeId})` : String(entry.nodeId))).join(", ");
}
