import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createLogger } from "../src/log.js";
import { type Interpreter, createInterpreter } from "../src/nlu/ai.js";

let answer: { status?: number; content?: string } = {}, seen: { authorization?: string; body?: { model: string; messages: { content: string }[] } } = {}, interpret: Interpreter;
const server = createServer(async (request, response) => {
  let body = ""; for await (const part of request) body += part;
  seen = { authorization: request.headers.authorization, body: JSON.parse(body) };
  response.writeHead(answer.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: { content: answer.content } }] }));
});
before(async () => { await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); interpret = createInterpreter({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: "ai-key", model: "some-model" }, createLogger("silent")); });
after(() => server.close());

test("turns the service's answer into a command", async () => {
  answer = { content: '```json\n{"intent":"update","target":"black hoodie","fields":{"price":950,"description":null}}\n```' };
  assert.deepEqual(await interpret("make the dark one 950", ["Clothing"], ""), { intent: "update", target: "black hoodie", fields: { price: 950 } });
  assert.equal(seen.authorization, "Bearer ai-key");
  assert.ok(seen.body!.messages[0]!.content.includes("Clothing"));
});
test("anything unusable is ignored, and the bot carries on without it", async () => {
  for (const bad of [{ content: "I'm sorry" }, { content: '{"intent":"drop_tables"}' }, { content: '{"intent":"update","fields":{"price":-5}}' }, { content: '{"intent":"unknown"}' }, { status: 500 }, {}]) {
    answer = bad;
    assert.equal(await interpret("some message here", [], ""), null, JSON.stringify(bad));
  }
});
