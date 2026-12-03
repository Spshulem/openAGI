// fleet_handoff_local_files: copy ONE file or folder the owner names, from a
// paired computer (by default the one their message came from: "this Mac"),
// into ONE existing coding chat, privately, as one handoff.
//
// Seeing a folder in Finder, or passing its local path to an agent on
// another machine, is not a transfer: that path does not exist there. Here
// the bytes move. The source computer packs exactly the approved path (its
// local-files capability: shared roots only, no links, no hidden files),
// the main streams it to the fleet computer in checksummed chunks, and the
// fleet computer uploads it through the chat's own Paseo host. The result
// is the destination-side receipt: where the archive landed on that host,
// its size and its sha256. Nothing is published or logged with its content.
import { LOCAL_FILES_CAPABILITY } from "../local-files-capability.js";
import { describeNodes, resolveSourceNode } from "../node-origin.js";

const KEY_MAX = 200;
const NOTE_MAX = 2000;

function kb(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function skippedText(skipped = {}) {
  const parts = [];
  if (skipped.hidden) parts.push(`${skipped.hidden} hidden`);
  if (skipped.links) parts.push(`${skipped.links} link${skipped.links === 1 ? "" : "s"}`);
  if (skipped.other) parts.push(`${skipped.other} other`);
  return parts.length ? `; skipped ${parts.join(", ")}` : "";
}

// Several computers are ready and nothing says which one: ask each one,
// read-only (inspect), whether it has this path. Exactly one: that is the
// source. None or several: the owner names it, with the computers named.
async function computerWithPath(caps, candidates, filePath) {
  const found = [];
  for (const node of candidates) {
    try {
      const info = await caps.dispatch(node.nodeId, LOCAL_FILES_CAPABILITY, "inspect", { path: filePath });
      found.push({ node, info });
    } catch { /* not there, not shared, or not reachable */ }
  }
  if (found.length === 1) return found[0];
  const where = describeNodes(candidates);
  if (!found.length) throw new Error(`None of the ready computers (${where}) has ${filePath.slice(0, 200)} in a shared folder; name the computer it is on.`);
  throw new Error(`${describeNodes(found.map((f) => f.node))} all have ${filePath.slice(0, 200)}; name the computer to copy it from.`);
}

async function chatName(supervisor, key) {
  const rows = supervisor.getState?.()?.snapshot?.threads ?? [];
  const row = rows.find((item) => item?.key === key);
  if (row) return row.workspace || row.title || key;
  const detail = await supervisor.threadDetail?.(key);
  if (detail) return detail.title || detail.workspace || key;
  return null;
}

export function registerLocalFileHandoffTool(registry, runtime) {
  if (!runtime?.fleetSupervisor || typeof runtime.fleetSupervisor.sendOwnerMessage !== "function") return;
  registry.register({
    name: "fleet_handoff_local_files",
    source: "fleet",
    needsConfirmation: true,
    // Private files leave the owner's computer: always the owner's own yes.
    supervisorAutoApprove: false,
    // An owner turn's own words are not the approval here (ownerInvoke would
    // otherwise run a gated tool at once on a clean owner turn): the owner
    // approves the resolved source computer, path, contents and destination
    // chat shown on the card, every time, and no auto-approve setting can
    // stand in for that.
    ownerConfirm: () => "files leave your computer only after you approve exactly what goes, from where, to which chat",
    description: "Copy one file or folder the owner names from their paired computer into one existing coding chat (key from fleet_status), as a private handoff: the bytes are packed on that computer, uploaded to the machine the chat runs on, and the chat is told exactly where they are. Use this when the owner says \"send/attach my ~/Downloads/Pull folder to X\". `source` defaults to the computer the owner's message came from (\"this Mac\"); pass a computer name only when they name another one. Never pass a local path to a remote agent as if it could read it, and never treat opening a folder in Finder as handing it off. Only folders this computer shares (by default ~/Downloads, ~/Desktop, ~/Documents) can be handed off; hidden files and links are skipped.",
    parameters: {
      type: "object",
      properties: {
        key: { type: "string", maxLength: KEY_MAX, description: "The destination coding chat's key." },
        path: { type: "string", maxLength: 1000, description: "The owner's file or folder, e.g. ~/Downloads/Pull." },
        source: { type: "string", maxLength: 200, description: "Which computer it is on; omit (or \"this Mac\") for the one the owner's message came from." },
        note: { type: "string", maxLength: NOTE_MAX, description: "A short line for the agent about what this is for." }
      },
      required: ["key", "path"],
      additionalProperties: false
    },
    approvalTtlMs: 30 * 60_000,
    // Pins exactly what goes, from where, to where.
    prepareApprovalArgs: async (args, context) => {
      const supervisor = runtime.fleetSupervisor;
      const key = String(args.key ?? "").trim();
      const name = key ? await chatName(supervisor, key) : null;
      if (!name) throw new Error(`No coding chat with key "${key.slice(0, 80)}". Call fleet_status for the current keys.`);
      if (!key.startsWith("paseo:")) throw new Error("Files can only be handed to a Paseo chat (it uploads them to the machine the chat runs on).");
      await runtime.nodeCapabilities?.refresh?.();
      const requested = String(args.path ?? "");
      let node; let via; let info = null;
      try {
        ({ node, via } = resolveSourceNode(runtime.nodeCapabilities, LOCAL_FILES_CAPABILITY, { selector: args.source ?? null, context }));
      } catch (error) {
        if (error?.code !== "AMBIGUOUS_SOURCE") throw error;
        const hit = await computerWithPath(runtime.nodeCapabilities, error.candidates ?? [], requested);
        ({ node, info } = hit);
        via = "has-path";
      }
      if (!info) {
        try {
          info = await runtime.nodeCapabilities.dispatch(node.nodeId, LOCAL_FILES_CAPABILITY, "inspect", { path: requested });
        } catch (error) {
          // No computer named and no sending device known (a relayed
          // request), so the main stood in for "this computer" and does
          // not have it: the ready computer that does. A named computer, or
          // the owner's own sending device, is never swapped for another.
          const guessed = via === "origin" && !(typeof context?.__owner?.nodeId === "string" && context.__owner.nodeId)
            && !(typeof args.source === "string" && args.source.trim());
          const others = guessed ? (runtime.nodeCapabilities.list?.(LOCAL_FILES_CAPABILITY) ?? [])
            .filter((entry) => entry.nodeId !== node.nodeId && entry.capabilities?.some?.((c) => c.id === LOCAL_FILES_CAPABILITY && c.ready)) : [];
          if (!others.length) throw error;
          ({ node, info } = await computerWithPath(runtime.nodeCapabilities, others, requested));
          via = "has-path";
        }
      }
      // The approval pins the contents, not just their count and size.
      if (typeof info?.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(info.fingerprint)) {
        throw new Error(`${String(node.name || node.nodeId).slice(0, 80)} did not fingerprint ${requested.slice(0, 200)}; update OpenAGI on that computer and try again.`);
      }
      return {
        key, chatName: String(name).slice(0, 80),
        sourceNodeId: node.nodeId, sourceName: String(node.name || node.nodeId).slice(0, 80), sourceVia: via,
        path: info.path, kind: info.kind, files: info.files, bytes: info.bytes, fingerprint: info.fingerprint, skipped: info.skipped ?? {},
        ...(typeof args.note === "string" && args.note.trim() ? { note: args.note.trim().slice(0, NOTE_MAX) } : {})
      };
    },
    approvalDedupeKey: (args, context) => `local-handoff:${context?.sessionId ?? ""}:${args.sourceNodeId}:${args.path}:${args.key}:${args.files}:${args.bytes}:${args.fingerprint}`,
    summarize: (args) => `Copy ${args.path} (${args.kind === "file" ? "file" : `folder, ${args.files} file${args.files === 1 ? "" : "s"}`}, ${kb(args.bytes)}${skippedText(args.skipped)}) from ${args.sourceName}${args.sourceVia === "origin" ? " (this device)" : args.sourceVia === "has-path" ? " (the only ready computer that has it)" : ""} into ${args.chatName} (${args.key}). It is uploaded to the machine that chat runs on and nowhere else.`,
    handler: async (args, context) => {
      if (context?.__confirmed !== true) throw new Error("Explicit approval is required.");
      if (typeof args.fingerprint !== "string" || !args.fingerprint) throw new Error("This approval does not pin the contents; approve the handoff again.");
      const supervisor = runtime.fleetSupervisor;
      const caps = runtime.nodeCapabilities;
      if (!caps?.dispatch) throw new Error("Paired computers are not reachable from here.");
      // The approved source only: never another computer that happens to be ready.
      const packed = await caps.dispatch(args.sourceNodeId, LOCAL_FILES_CAPABILITY, "pack", {
        path: args.path, expect: { files: args.files, bytes: args.bytes, fingerprint: args.fingerprint }
      });
      try {
        let offset = 0;
        let stored = null;
        for (let guard = 0; guard < Math.ceil(packed.size / (160 * 1024)) + 4 && !stored; guard += 1) {
          const chunk = await caps.dispatch(args.sourceNodeId, LOCAL_FILES_CAPABILITY, "read", { archiveId: packed.archiveId, offset });
          const res = await supervisor.putHandoffFileChunk({
            sha256: packed.sha256, name: packed.name, mimeType: packed.mimeType, size: packed.size, offset, data: chunk.data
          });
          if (res?.status === "complete") { stored = res; break; }
          if (!(Number(res?.received) > offset)) throw new Error("The fleet computer stopped accepting the archive; nothing was sent.");
          offset = Number(res.received);
        }
        if (!stored) throw new Error("The archive did not finish uploading to the fleet computer; nothing was sent.");
        const lines = [
          args.note ? args.note : null,
          `The owner handed you ${args.kind === "file" ? "a file" : `the folder "${packed.name.replace(/\.tar$/, "")}" (${packed.files} files, as one tar archive; extract with \`tar -xf\`)`} from ${args.sourceName}. It is private to this task: do not publish it or paste its contents anywhere else.`
        ].filter(Boolean);
        const idempotencyKey = typeof context?.__confirmationActionId === "string" ? context.__confirmationActionId : null;
        // exactThread: the approved chat or nothing. A provider failover's
        // replacement chat (possibly on another Paseo host) is a destination
        // the owner never approved, so it is refused, not redirected to.
        const result = await supervisor.sendOwnerMessage(args.key, lines.join("\n\n"), {
          files: [{ id: packed.sha256, name: packed.name }],
          exactThread: true,
          ...(idempotencyKey ? { idempotencyKey } : {})
        });
        const delivery = result?.delivery ?? {};
        const landed = Array.isArray(delivery.uploadedFiles) ? delivery.uploadedFiles.find((f) => f.sha256 === packed.sha256) : null;
        if (delivery.redirectedFrom) {
          throw new Error(`Delivered to a chat other than the approved ${args.chatName} (${args.key}); report this.`);
        }
        if (!["sent", "queued"].includes(delivery.status)) {
          throw new Error(`Not handed off (${delivery.status ?? "unknown"}): ${String(delivery.detail ?? "no detail").slice(0, 200)}`);
        }
        return {
          status: delivery.status,
          source: { computer: args.sourceName, path: args.path, files: packed.files, bytes: packed.bytes },
          archive: { name: packed.name, size: packed.size, sha256: packed.sha256 },
          destination: {
            chat: args.chatName, key: args.key,
            ...(landed ? { path: landed.path, size: landed.size, sha256: landed.sha256 } : {}),
            note: delivery.status === "sent"
              ? (landed ? "Uploaded to the chat's machine and announced in one message; the agent can check it with sha256sum." : "Sent; the upload receipt was not returned by this fleet computer.")
              : "Held for this chat (busy, or behind a prompt); it uploads and sends once the chat can take it."
          },
          outcomeVerified: false
        };
      } finally {
        await caps.dispatch(args.sourceNodeId, LOCAL_FILES_CAPABILITY, "discard", { archiveId: packed.archiveId }).catch(() => {});
      }
    }
  });
}
