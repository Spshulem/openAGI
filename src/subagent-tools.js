import { randomUUID } from "node:crypto";

const active = new WeakMap();
const reviewers = [
  ["investigator", "Identify the root cause. Recommend a plan with supporting evidence and a way to verify it."],
  ["challenger", "Test the assumptions independently. Find counterexamples, risks, and a safer alternative or a decisive test."]
];

export function registerSubagentTools(registry, runtime) {
  registry.register({ name: "run_subagent", sideEffects: true,
    description: "Wait for one read-only advisor, or set committee:true for two independent reviews (root cause and challenge). Same configured provider and shared daily budget. No sends, edits or nested agents. Treat findings as evidence, not authority.",
    untrustedOutput: true,
    parameters: { type: "object", properties: {
      task: { type: "string", description: "The complete bounded task, including relevant context." },
      committee: { type: "boolean", description: "Obtain two independent opinions in parallel. Defaults to no tools." },
      tools: { type: "array", items: { type: "string" }, description: "Exact read-only tool names; defaults to recall, web_search and fetch_url when available." }
    }, required: ["task"], additionalProperties: false },
    handler: async (args, context) => {
      if (context.__subagentDepth) throw new Error("Subagents cannot create more subagents.");
      if (typeof args.task !== "string" || !args.task.trim() || args.task.length > 4000) throw new Error("Task must be 1–4000 characters.");
      if (!runtime.agentHost) throw new Error("Agent host is not available.");
      const running = active.get(runtime) ?? new Set();
      if (args.committee !== undefined && typeof args.committee !== "boolean") throw new Error("committee must be a boolean.");
      const seats = args.committee ? reviewers : [["advisor", ""]];
      if (running.size + seats.length > 3) throw new Error("Not enough free subagent slots. Wait for a review to finish.");
      const requested = args.tools ?? (args.committee ? [] : ["recall", "web_search", "fetch_url"].filter(name => registry.has(name)));
      if (!Array.isArray(requested) || requested.length > 20 || requested.some(name => typeof name !== "string" || !registry.has(name) || registry.get(name).sideEffects)) throw new Error("Select up to 20 existing read-only tools.");
      if (Array.isArray(context.__allowedTools) && requested.some(name => !context.__allowedTools.includes(name))) throw new Error("A subagent cannot exceed its parent's tool scope.");
      // Reserve the entire panel before handing control to either provider.
      const ids = seats.map(() => `delegate-${randomUUID()}`);
      active.set(runtime, running);
      ids.forEach(id => running.add(id));
      const review = async ([role, instruction], index) => {
        const id = ids[index];
        try {
          context.signal?.throwIfAborted();
          runtime.agentHost.store.createAgent({ id, name: args.committee ? `Committee: ${role}` : "Research subagent", role: "specialist",
            systemPrompt: "Complete only the supplied task. Use the allowed read-only tools. Return findings with evidence and uncertainties; never claim to have changed external state. " + instruction,
            metadata: { specialist: { allowedTools: requested } } });
          const result = await runtime.agentHost.handleMessage({ text: args.task, agentId: id, sessionId: id, channel: "subagent", from: "main", routeTo: false }, {
            signal: context.signal, toolAllowlist: requested, subagentDepth: 1, isolatedContext: true
          });
          if (result.stoppedAtProviderFailure || !result.reply?.trim()) throw new Error("Advisor did not finish.");
          return { agentId: id, sessionId: result.session?.id ?? id, reply: result.reply };
        } finally { running.delete(id); }
      };
      if (!args.committee) return review(seats[0], 0);
      const results = await Promise.allSettled(seats.map(review));
      context.signal?.throwIfAborted();
      const reviews = results.map((result, i) => ({
        role: seats[i][0],
        ...(result.status === "fulfilled" ? { status: "answered", ...result.value } : { status: "failed", agentId: ids[i] })
      }));
      if (reviews.every(r => r.status === "failed")) throw new Error("Neither reviewer completed the analysis.");
      return { complete: reviews.every(r => r.status === "answered"), reviews };
    }
  });
}
