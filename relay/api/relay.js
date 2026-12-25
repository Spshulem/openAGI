import { createNodeRelayHandler } from "../src/node-server.js";

const { handler } = createNodeRelayHandler({ env: process.env });

export default handler;
