import assert from "node:assert/strict";
import { after, test } from "node:test";
import { type World, OWNER, STRANGER, createWorld, stopPostgres } from "./support/world.js";

after(stopPostgres);
const scene = (name: string, run: (world: World) => Promise<void>, env?: Record<string, string>) => test(name, async () => { const world = await createWorld({ env }); try { await run(world); } finally { await world.close(); } });
const until = async (check: () => boolean | Promise<boolean>, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await check()) return; await new Promise((resolve) => setTimeout(resolve, 20)); } assert.fail("It did not happen in time"); };

scene("people who are not on the list get nothing but their own ID", async (world) => {
  const stranger = world.person(STRANGER);
  assert.equal(await stranger.say("/start"), "This bot is private. Your Telegram ID is 9999. The owner can add it to give you access.");
  assert.equal(await stranger.say("/products"), "", "and only once a minute");
  assert.equal((await world.pool.query("select 1 from conversations")).rowCount, 0);
  const group = stranger.message({ text: "/products" });
  Object.assign(group.message!, { from: { id: OWNER, is_bot: false, first_name: "x" }, chat: { id: -5, type: "group", title: "g" } });
  assert.equal(await world.person().send(group), "", "groups are ignored, even for the owner");
});

scene("an update that Telegram repeats is handled once", async (world) => {
  const me = world.person();
  await me.say("Add Mug, price 250 taka, category Kitchen, stock 10");
  await me.say("save as draft");
  const update = me.message({ text: "sold 3" });
  await me.send(update);
  assert.equal(await me.send(update), "");
  assert.equal((await world.products())[0].stock, 7);
});

scene("messages sent quickly are handled in order", async (world) => {
  const me = world.person();
  await me.send(...["/add", "Mug", "250", "Kitchen"].map((text) => me.message({ text })));
  const [{ state }] = (await world.pool.query("select state from conversations")).rows;
  assert.deepEqual(state.draft.fields, { name: "Mug", price: 250, category: "Kitchen" });
});

scene("the webhook accepts only calls with Telegram's secret", async (world) => {
  const update = world.person().message({ text: "/start" });
  const post = (secret?: string) => world.api.inject({ method: "POST", url: "/telegram/webhook", payload: update, headers: secret ? { "x-telegram-bot-api-secret-token": secret } : {} });
  assert.equal((await post()).statusCode, 401);
  assert.equal((await post("wrong")).statusCode, 401);
  assert.equal(world.telegram.calls.length, 0);
  assert.equal((await post(world.config.webhookSecret)).statusCode, 200);
  assert.ok(world.telegram.calls.some((call) => call.method === "sendMessage"));
});

scene("webhook mode registers its address, secret and commands in both languages", async (world) => {
  await world.bot.start();
  const hook = world.telegram.calls.find((call) => call.method === "setWebhook")!;
  assert.deepEqual([hook.url, hook.secret_token, hook.allowed_updates], ["https://shop.test/telegram/webhook", world.config.webhookSecret, ["message", "callback_query"]]);
  const commands = world.telegram.calls.filter((call) => call.method === "setMyCommands");
  assert.equal(commands.length, 2);
  assert.deepEqual((commands[0]!.commands as { command: string }[]).map((item) => item.command), ["add", "products", "search", "edit", "delete", "categories", "stats", "cancel", "language", "start"]);
}, { PUBLIC_URL: "https://shop.test" });

scene("without a public address the bot fetches messages itself, and confirms them only when done", async (world) => {
  const me = world.person();
  await world.bot.start();
  world.telegram.queue.push(me.message({ text: "/add" }), me.message({ text: "Mug" }));
  await until(() => world.telegram.state.confirmed >= 3);
  assert.ok(world.telegram.calls.some((call) => call.text === "What's the price?"));
  await world.bot.stop();
});

scene("while the database is down, nothing is lost: the message is handled when it is back", async (world) => {
  const me = world.person(), update = me.message({ text: "/start" }), query = world.pool.query.bind(world.pool);
  world.pool.query = (() => Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }))) as never;
  const post = () => world.api.inject({ method: "POST", url: "/telegram/webhook", payload: update, headers: { "x-telegram-bot-api-secret-token": world.config.webhookSecret } });
  assert.equal((await post()).statusCode, 500, "so Telegram sends it again");
  assert.equal((await world.request("GET", "/health")).status, 503);
  world.pool.query = query;
  assert.equal((await post()).statusCode, 200);
  assert.ok(world.telegram.calls.some((call) => call.text?.startsWith("Hi!")));
});

scene("an unexpected error is reported to the person, with nothing half saved", async (world) => {
  const me = world.person();
  await me.say("Add Mug, price 250 taka, category Kitchen");
  for (let i = 0; i < 5; i++) await me.say("skip");
  await world.pool.query("alter table product_changes add constraint broken check (action <> 'create')");
  assert.match(await me.tap("Publish"), /Something went wrong and nothing was changed\. Please try again\. \(Reference: \w+\)/);
  assert.equal((await world.products()).length, 0);
  await world.pool.query("alter table product_changes drop constraint broken");
  assert.match(await me.tap("Publish"), /is published/);
});

scene("when photo storage fails the person is told, and can send it again", async (world) => {
  const me = world.person();
  await me.say("add photos");
  await me.say("Add Mug, price 250 taka, category Kitchen, size M");
  world.s3.state.failing = true;
  assert.match(await me.send(me.photo("a")), /couldn't save that photo/);
  world.s3.state.failing = false;
  assert.match(await me.send(me.photo("a")), /Photo saved/);
  assert.equal(world.s3.objects.size, 1);
});

scene("Telegram's rate limits and temporary errors are retried", async (world) => {
  const me = world.person();
  world.telegram.state.failNext = { method: "sendMessage", code: 429, times: 2 };
  assert.match(await me.say("/start"), /Hi!/);
});

scene("a product photo is still shown when Telegram's copy is gone", async (world) => {
  const me = world.person();
  await me.say("Add Mug, price 250 taka, category Kitchen, size M");
  await me.send(me.photo("a"));
  await me.say("save as draft");
  world.telegram.state.failNext = { method: "sendPhoto", code: 400, times: 1 };
  assert.match(await me.say("show me the mug"), /Mug/);
  const photo = world.telegram.calls.findLast((call) => call.method === "sendPhoto")!;
  assert.equal(photo.upload, true, "sent from our own storage instead");
  assert.match(String((await world.pool.query("select telegram_file_id from product_images")).rows[0].telegram_file_id), /^sent-/);
});
