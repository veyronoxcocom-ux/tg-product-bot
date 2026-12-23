import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttp } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createBackup, folderStorage, listBackups, restoreBackup } from "../src/backup.js";
import { loadConfig } from "../src/config.js";
import { migrate } from "../src/db.js";
import { cleanUp } from "../src/housekeeping.js";
import { hideToken } from "../src/log.js";
import { backupStorage, imageStorage } from "../src/storage.js";
import { ADMIN_KEY, OWNER, READ_KEY, TOKEN, type World, createWorld, jpeg, stopPostgres } from "./support/world.js";

after(stopPostgres);
const scene = (name: string, run: (world: World) => Promise<void>) => test(name, async () => { const world = await createWorld(); try { await run(world); } finally { await world.close(); } });

async function fill(world: World) {
  const me = world.person();
  await me.say("Add কালো হুডি, price 1200 taka, category পোশাক, size M");
  await me.send(me.photo("a"));
  await me.say("save as draft");
  await me.say("price 950");
  await me.say("Add a scarf for 300 taka");
  return me;
}

scene("a backup restores products, photos, history and the unfinished chat into an empty system", async (world) => {
  await fill(world);
  const folder = await mkdtemp(join(tmpdir(), "backup-")), other = await createWorld();
  try {
    const target = folderStorage(folder);
    assert.deepEqual(await createBackup(world.pool, world.storage, target).then(({ products, newImages, missingImages }) => ({ products, newImages, missingImages })), { products: 1, newImages: 1, missingImages: [] });
    assert.equal((await createBackup(world.pool, world.storage, target)).newImages, 0, "photos are copied once");
    assert.equal((await listBackups(target)).length, 2);

    const result = await restoreBackup(other.pool, other.storage, target);
    assert.deepEqual([result.products, result.restoredImages, result.missingImages], [1, 1, []]);
    assert.deepEqual(await other.products(), await world.products());
    assert.deepEqual([...other.s3.objects.values()].map((item) => item.body), [...world.s3.objects.values()].map((item) => item.body));
    const me = other.person();
    assert.match(await me.say("Winter"), /Which sizes/, "the conversation goes on where it was");
    await me.say("save as draft");
    assert.deepEqual((await other.products()).map((item) => item.id), [1001, 1002], "new IDs continue after the restored ones");
    await assert.rejects(restoreBackup(other.pool, other.storage, target), /already has products/);
    await restoreBackup(other.pool, other.storage, target, { replace: true });
    assert.equal((await other.products()).length, 1);
  } finally { await other.close(); await rm(folder, { recursive: true, force: true }); }
});

scene("the daily clean-up erases only what is old and unused", async (world) => {
  const me = await fill(world);
  await me.send(me.photo("waiting")); // Belongs to the unfinished scarf.
  await world.pool.query("insert into product_images (storage_key, mime, bytes, sha256, created_at) values ('products/lost.jpg', 'image/jpeg', 1, 'x', now() - interval '8 days')");
  await world.pool.query("update product_images set created_at = now() - interval '8 days'");
  assert.deepEqual(await cleanUp(world.pool, world.storage), { images: 1, products: 0 });
  await me.say("cancel");
  await me.say("delete কালো হুডি");
  await me.say("yes");
  assert.deepEqual(await cleanUp(world.pool, world.storage), { images: 0, products: 0 }, "the cancelled scarf's photo can still be brought back, the deleted product too");
});

scene("30 days after deletion a product and its photos are gone for good", async (world) => {
  const me = await fill(world);
  await me.say("delete কালো হুডি");
  await me.say("yes");
  await world.pool.query("update products set deleted_at = now() - interval '31 days'");
  assert.deepEqual(await cleanUp(world.pool, world.storage), { images: 1, products: 1 });
  assert.equal(world.s3.objects.size, 0);
  assert.equal((await world.pool.query("select 1 from products")).rowCount, 0);
});

scene("migrations run once, and tables are closed to outside database roles", async (world) => {
  assert.deepEqual(await migrate(world.pool), []);
  const open = (await world.pool.query("select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and not relrowsecurity")).rows;
  assert.deepEqual(open, []);
});

test("settings: every problem is listed, and values are never printed", () => {
  assert.throws(() => loadConfig({ TELEGRAM_BOT_TOKEN: "my-secret-token", API_ADMIN_KEY: "short-secret" }), (error: Error) => {
    for (const name of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_IDS", "DATABASE_URL", "SUPABASE_URL", "API_ADMIN_KEY"]) assert.ok(error.message.includes(name), name);
    return !error.message.includes("secret");
  });
  assert.equal(hideToken(`https://api.telegram.org/file/bot${TOKEN}/x.jpg`), "https://api.telegram.org/file/bot[token]/x.jpg");
});

scene("the real program: starts, talks, survives a restart mid-conversation, and never logs secrets", async (world) => {
  const env = { PATH: process.env.PATH, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_USER_IDS: String(OWNER), TELEGRAM_API_ROOT: world.telegram.url, DATABASE_URL: world.config.DATABASE_URL, S3_ENDPOINT: world.s3.url, S3_ACCESS_KEY_ID: "test-key", S3_SECRET_ACCESS_KEY: "test-secret",
    S3_BUCKET: "photos", BACKUP_S3_BUCKET: "backups", IMAGE_PUBLIC_BASE_URL: "https://images.test/photos", API_ADMIN_KEY: ADMIN_KEY, API_READ_KEY: READ_KEY, PORT: String(30_000 + Math.floor(Math.random() * 9000)), LOG_LEVEL: "debug" };
  let output = "";
  const start = () => { const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], { env }); for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => { output += data; }); return child; };
  const heard = async (text: string, from: number) => { for (let i = 0; i < 400; i++) { if (world.telegram.calls.slice(from).some((call) => (call.text ?? call.caption ?? "").includes(text))) return; await new Promise((resolve) => setTimeout(resolve, 25)); } assert.fail(`Never said "${text}".\n${output}`); };
  const stop = (child: ReturnType<typeof start>) => new Promise<number | null>((resolve) => { child.on("exit", resolve); child.kill("SIGTERM"); });
  const me = world.person();

  let child = start();
  world.telegram.queue.push(me.message({ text: "Add Mug, price 250 taka" }));
  await heard("Which category?", 0);
  assert.equal(((await (await fetch(`http://127.0.0.1:${env.PORT}/health`)).json()) as { status: string }).status, "ok");
  assert.equal(await stop(child), 0, "stops cleanly");

  child = start();
  const from = world.telegram.calls.length;
  world.telegram.queue.push(me.message({ text: "Kitchen" }));
  await heard("Which sizes are available?", from);
  world.telegram.queue.push(me.message({ text: "save as draft" }));
  await heard("saved as a draft", from);
  for (let i = 0; i < 100 && ![...world.s3.objects.keys()].some((key) => key.startsWith("backups/database/")); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok([...world.s3.objects.keys()].some((key) => key.startsWith("backups/database/")), "the first backup is made");
  assert.equal(await stop(child), 0);
  for (const secret of [TOKEN, ADMIN_KEY, READ_KEY, "test-secret", "postgres:test"]) assert.ok(!output.includes(secret), "no secrets in the log");
});

test("photos and backups can be kept in Supabase Storage with only its address and secret key", async () => {
  const files = new Map<string, Buffer>(); let failures = 0;
  const server = createHttp(async (request, response) => {
    const parts: Buffer[] = []; for await (const part of request) parts.push(part as Buffer);
    const [, bucket, key] = /^\/storage\/v1\/object\/([^/]+)\/(.+)$/.exec(decodeURIComponent(request.url!))!;
    const refuse = (code: number, body: object) => void response.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (failures-- > 0) return refuse(503, { message: "busy" });
    if (request.headers.apikey !== "sb_secret_test") return refuse(400, { statusCode: "403", error: "Unauthorized" });
    // These two answers are copied from the real service.
    if (bucket !== "products" && bucket !== "backups") return refuse(400, { statusCode: "404", error: "Bucket not found", message: "Bucket not found", code: "NoSuchBucket" });
    if (request.method === "POST") { files.set(`${bucket}/${key}`, Buffer.concat(parts)); return refuse(200, { Key: key }); }
    const found = files.get(`${bucket}/${key}`);
    if (!found) return refuse(400, { statusCode: "404", error: "not_found", message: "Object not found", code: "NoSuchKey" });
    if (request.method === "DELETE") files.delete(`${bucket}/${key}`);
    response.writeHead(200).end(found);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const base = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_USER_IDS: "1", DATABASE_URL: "postgresql://x", API_ADMIN_KEY: ADMIN_KEY, API_READ_KEY: READ_KEY };
  const env = { ...base, SUPABASE_URL: `${address}/`, SUPABASE_SECRET_KEY: "sb_secret_test", BACKUP_S3_BUCKET: "backups" };
  try {
    const config = loadConfig(env), photos = imageStorage(config);
    assert.equal(config.IMAGE_PUBLIC_BASE_URL, `${address}/storage/v1/object/public/products`);
    failures = 1;
    await photos.put("products/2026/a.jpg", jpeg("one"), "image/jpeg");
    assert.deepEqual(Buffer.from((await photos.get("products/2026/a.jpg"))!), jpeg("one"));
    await photos.remove("products/2026/a.jpg");
    assert.equal(await photos.get("products/2026/a.jpg"), null);
    await photos.remove("products/2026/a.jpg");
    await backupStorage(config)!.put("database/x", Buffer.from("copy"), "application/gzip");
    assert.deepEqual([...files.keys()], ["backups/database/x"]);
    await assert.rejects(imageStorage(loadConfig({ ...env, S3_BUCKET: "missing" })).get("a"), /Bucket not found/, "a wrong bucket is an error, not a missing photo");
    await assert.rejects(imageStorage(loadConfig({ ...env, SUPABASE_SECRET_KEY: "sb_secret_wrong" })).put("a", jpeg("a"), "image/jpeg"), /Unauthorized/);
  } finally { server.closeAllConnections(); server.close(); }
  assert.throws(() => loadConfig({ ...env, SUPABASE_SECRET_KEY: "sb_publishable_x" }), /publishable key/);
  assert.throws(() => loadConfig({ ...env, SUPABASE_SECRET_KEY: "" }), /Set both/);
  assert.throws(() => loadConfig({ ...env, S3_ENDPOINT: address }), /not both/);
  assert.throws(() => loadConfig(base), /Photo storage: set SUPABASE_URL/);
});
