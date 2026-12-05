// Loopback-only macOS smoke fixture. Uses the real relay and broker with a
// deterministic upstream. Never contacts a provider, runs a tool, or holds
// captured audio. Use the fixture bearer only with this process.
import http from "node:http";
import { EventEmitter } from "node:events";
import { attachVoiceRelay } from "../../src/voice/relay.js";
import { createVoiceSessionFactory } from "../../src/voice/broker.js";
import { InMemoryAgentStore } from "../../src/agent-store.js";

const token = "mac-on-call-fixture-token";
const sessionID = "devices:supervisor:main";
const store = new InMemoryAgentStore();
const starts = [];
const commits = [];
const context = [];
let closed = 0;

class FixtureUpstream extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  constructor() {
    super();
    this.start = starts.length + 1;
    this.emitLater({ type: "session.created" });
  }
  emitLater(event) {
    queueMicrotask(() => this.emit("message", JSON.stringify(event)));
  }
  send(message) {
    const event = JSON.parse(message);
    const id = `fixture-${this.start}`;
    if (event.type === "session.update") {
      starts.push(event.session.instructions);
      this.emitLater({ type: "session.updated" });
    } else if (event.type === "conversation.item.create") {
      if (event.item.role === "system") context.push(event.item.content[0].text);
    } else if (event.type === "input_audio_buffer.commit") {
      commits.push(this.start);
      this.emitLater({ type: "input_audio_buffer.committed", item_id: id });
      this.emitLater({
        type: "conversation.item.input_audio_transcription.completed", item_id: id,
        transcript: this.start === 1 ? "What does the QA decision unblock?" : "Can we test that first?"
      });
    } else if (event.type === "response.create") {
      const response = this.start === 1 ? "It unblocks the QA build." : "Yes, test the QA build first.";
      this.emitLater({ type: "response.created", response: { id } });
      this.emitLater({ type: "response.output_audio.delta", item_id: id, response_id: id, delta: Buffer.alloc(4800).toString("base64") });
      this.emitLater({ type: "response.done", response: { id, status: "completed", output: [{ type: "message",
        content: [{ type: "output_audio", transcript: response }] }] } });
    }
  }
  close() { if (this.readyState === 1) closed++; this.readyState = 3; }
}

const factory = createVoiceSessionFactory({
  runtime: { agentHost: { store } },
  env: { OPENAI_API_KEY: "synthetic-no-provider-call" },
  upstreamFactory: () => new FixtureUpstream()
});
const relay = attachVoiceRelay({
  env: { OPENAGI_VOICE: "1" }, getAuthToken: () => token,
  createSession: (params, io) => factory.create(params, io)
});
const server = http.createServer((req, res) => {
  if (req.url !== "/evidence") { res.writeHead(404).end(); return; }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
    starts, commits, context, closed,
    history: store.getSession(sessionID).messages.map(({ role, content }) => ({ role, content }))
  }));
});
server.on("upgrade", relay.upgrade);
server.listen(0, "127.0.0.1", () => console.log(`http://127.0.0.1:${server.address().port}`));
process.on("SIGTERM", () => { relay.close(); server.close(); });
