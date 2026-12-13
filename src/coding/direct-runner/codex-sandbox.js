import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { resolveHarnessBinary } from "./resolve-binary.js";

const execute = promisify(execFile);

// Probe inside the worker, not the interactive installer or the paired Hub.
// A successful login does not establish that this service can run a tool.
export async function checkLinuxSandbox(binary, env) {
  const bin = resolveHarnessBinary(binary, env);
  const root = await mkdtemp(path.join(os.tmpdir(), "openagi-sandbox-"));
  try {
    await execute(bin, ["sandbox", "--", "/usr/bin/true"], {
      cwd: root, env: { HOME: root, CODEX_HOME: root, PATH: env.PATH ?? "/usr/bin:/bin" },
      timeout: 8000, maxBuffer: 32 * 1024, killSignal: "SIGKILL"
    });
    return "ready";
  } catch (error) {
    if (error.code === "ENOENT") return "codex_not_found";
    if (/bwrap:|namespace|operation not permitted/i.test(error.stderr ?? "")) return "sandbox_denied";
    return "probe_failed";
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// One probe for a burst of turns. Never cache an exception or echo CLI output
// into the queue. Recheck in the service before releasing held work.
export function sandboxReadiness(probe, now = Date.now) {
  let last = null;
  let pending = null;
  return {
    status: () => last && { ...last },
    async check() {
      if (!pending && (!last || now() - last.checkedAt >= 60_000)) {
        pending = Promise.resolve().then(probe).catch(() => "probe_failed").then(state => {
          last = { state, checkedAt: now() };
        }).finally(() => { pending = null; });
      }
      await pending;
      if (last.state !== "ready") {
        const reason = last.state === "sandbox_denied" ? "Linux denied the worker’s Codex sandbox"
          : last.state === "codex_not_found" ? "codex_spawn_error: Codex is missing from the worker’s PATH"
            : "The worker could not verify its Codex sandbox";
        throw Object.assign(new Error(reason + ". No prompt sent."), {
          code: "codex_sandbox_unavailable", promptSubmitted: false
        });
      }
    }
  };
}
