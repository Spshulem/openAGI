# iPhone Supervisor chat continuity smoke

Drives the real iPhone app (simulator) against one isolated hub to check
that the Supervisor chat is one durable conversation whose messages carry
the selected Needs You decision:

1. Ask about the fixture decision the deck shows first.
2. Follow up with "What does that unblock?" without naming it.
3. Leave the chat, quit and reopen the app: the same conversation and the
   same reply target come back.
4. Move the deck to the other decision: the next message is about that one
   only.

- `hub.mjs`: an isolated hub with one paired phone, two synthetic decisions
  built by the production card builder, and a model that only reports what
  reached it: every reply says which item it was about and how many earlier
  turns of the conversation it saw. Card actions are refused, nothing is
  approved or merged, and nothing touches `~/.openagi`. Writes `hub.json` and
  `calls.jsonl` (one line per model call: input, selected item, earlier
  turns).
- `run-smoke.sh <out> <simulator-udid> <lan-ip>` (on a Mac): starts the hub
  on the Mac's LAN address (the iPhone client refuses loopback), runs
  `SupervisorContinuityHubTests` in the simulator, then saves `history.json`
  (the hub's stored conversation), the result bundle and its screenshots.

This exercises the real client code, transport and hub. It is a simulator
on the same Mac as the hub, not a physical iPhone or TestFlight build, and
the model is a recorder, not a language model.
