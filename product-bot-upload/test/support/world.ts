import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { type IncomingMessage, type Server, createServer as createHttp } from "node:http";
import { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import type { Update } from "grammy/types";
import { createServer } from "../../src/api.js";
import { createBot } from "../../src/bot/telegram.js";
import { type Config, loadConfig } from "../../src/config.js";
import { createPool, migrate } from "../../src/db.js";
import { createLogger } from "../../src/log.js";
import type { Interpreter } from "../../src/nlu/ai.js";
import { imageStorage } from "../../src/storage.js";

const read = async (request: IncomingMessage) => { const parts: Buffer[] = []; for await (const part of request) parts.push(part as Buffer); return Buffer.concat(parts); };
const listen = (server: Server) => new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));

/** A small JPEG-like file with its own content, so two photos are never the same. */
export const jpeg = (label: string, size = 400) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(label), Buffer.alloc(size, 7)]);

/** Stores objects in memory and insists on signed requests, like a real S3 service. */
export async function fakeS3() {
  const objects = new Map<string, { body: Buffer; type: string }>();
  const state = { failing: false };
  const server = createHttp(async (request, response) => {
    const body = await read(request), key = decodeURIComponent(request.url!.split("?")[0]!.slice(1));
    if (state.failing) return void response.writeHead(400).end("InternalError");
    if (!request.headers.authorization?.startsWith("AWS4-HMAC-SHA256 Credential=test-key/")) return void response.writeHead(403).end("SignatureDoesNotMatch");
    if (request.method === "PUT") { objects.set(key, { body, type: String(request.headers["content-type"]) }); return void response.writeHead(200).end(); }
    const found = objects.get(key);
    if (request.method === "DELETE") { objects.delete(key); return void response.writeHead(204).end(); }
    if (!found) return void response.writeHead(404).end("NoSuchKey");
    response.writeHead(200, { "content-type": found.type }).end(found.body);
  });
  return { url: await listen(server), objects, state, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

export interface Sent { method: string; chat_id?: number; message_id?: number; text?: string; caption?: string; reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] }; [key: string]: unknown }

/** Answers the way Telegram does and records every call. */
export async function fakeTelegram(token: string) {
  const calls: Sent[] = [], files = new Map<string, Buffer>(), queue: Update[] = [];
  const state = { failNext: undefined as undefined | { method: string; code: number; times: number }, confirmed: 0 };
  let nextMessage = 1000;
  const server = createHttp(async (request, response) => {
    const body = await read(request), url = request.url!;
    if (url.startsWith("/file/")) {
      const file = files.get(url.split("/").at(-1)!);
      return void (url.startsWith(`/file/bot${token}/`) && file ? response.writeHead(200).end(file) : response.writeHead(404).end());
    }
    const reply = (code: number, content: object) => response.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(content));
    if (!url.startsWith(`/bot${token}/`)) return void reply(401, { ok: false, error_code: 401, description: "Unauthorized" });
    const method = url.split("/").at(-1)!;
    const isJson = String(request.headers["content-type"]).includes("json");
    const args = isJson && body.length ? JSON.parse(body.toString()) : {};
    if (!isJson) { // A photo sent as a file.
      const form = body.toString("latin1");
      for (const match of form.matchAll(/name="(\w+)"\r?\n\r?\n([\s\S]*?)\r?\n--/g)) args[match[1]!] = match[2]!.startsWith("{") || match[2]!.startsWith("[") ? JSON.parse(Buffer.from(match[2]!, "latin1").toString()) : Buffer.from(match[2]!, "latin1").toString();
      args.upload = true;
    }
    if (state.failNext?.method === method && state.failNext.times-- > 0) return void reply(state.failNext.code, { ok: false, error_code: state.failNext.code, description: "failure for a test", parameters: { retry_after: 0.01 } });
    if (method === "getUpdates") {
      state.confirmed = Math.max(state.confirmed, args.offset ?? 0);
      while (queue.length && queue[0]!.update_id < (args.offset ?? 0)) queue.shift();
      if (!queue.length && args.timeout) await new Promise((resolve) => setTimeout(resolve, 50));
      return void reply(200, { ok: true, result: queue.slice(0, 100) });
    }
    if (method === "getFile") return void (files.has(args.file_id) ? reply(200, { ok: true, result: { file_id: args.file_id, file_unique_id: "u", file_path: args.file_id } }) : reply(400, { ok: false, error_code: 400, description: "Bad Request: invalid file_id" }));
    const id = nextMessage++;
    calls.push({ method, message_id: id, ...args });
    if (method === "getMe") return void reply(200, { ok: true, result: { id: 1, is_bot: true, first_name: "Shop", username: "shop_test_bot" } });
    if (method === "sendMediaGroup") return void reply(200, { ok: true, result: (args.media as unknown[]).map((_, i) => ({ message_id: id + i, photo: [{ file_id: `sent-${id}-${i}` }] })) });
    const chat = { id: Number(args.chat_id), type: "private" };
    if (method === "sendPhoto") return void reply(200, { ok: true, result: { message_id: id, date: 1, chat, photo: [{ file_id: `sent-${id}` }] } });
    if (method === "sendMessage") return void reply(200, { ok: true, result: { message_id: id, date: 1, chat, text: args.text } });
    reply(200, { ok: true, result: true });
  });
  return { url: await listen(server), calls, files, queue, state, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

export const TOKEN = "123456789:TEST-token-that-is-long-enough-for-checks";
export const OWNER = 4242, HELPER = 4343, STRANGER = 9999;
export const ADMIN_KEY = "admin-".padEnd(40, "a"), READ_KEY = "read-".padEnd(40, "r");

let cluster: { server: EmbeddedPostgres; folder: string; port: number } | undefined;
async function postgres() {
  if (cluster) return cluster;
  const folder = await mkdtemp(join(tmpdir(), "product-bot-")), port = 40_000 + Math.floor(Math.random() * 20_000);
  const server = new EmbeddedPostgres({ databaseDir: join(folder, "data"), user: "postgres", password: "test", port, persistent: false, onLog() {}, onError() {}, initdbFlags: ["--encoding=UTF8", "--locale=C.UTF-8"] });
  await server.initialise();
  await server.start();
  return (cluster = { server, folder, port });
}
export async function stopPostgres() {
  await cluster?.server.stop();
  if (cluster) await rm(cluster.folder, { recursive: true, force: true });
  cluster = undefined;
}

/** A complete service with an empty database, storage and Telegram of its own. */
export async function createWorld(options: { env?: Record<string, string>; interpret?: Interpreter } = {}) {
  const { server, port } = await postgres(), name = `t${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await server.createDatabase(name);
  const s3 = await fakeS3(), telegram = await fakeTelegram(TOKEN);
  const env = {
    TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_USER_IDS: `${OWNER},${HELPER}`, TELEGRAM_API_ROOT: telegram.url, DATABASE_URL: `postgresql://postgres:test@127.0.0.1:${port}/${name}`,
    S3_ENDPOINT: s3.url, S3_ACCESS_KEY_ID: "test-key", S3_SECRET_ACCESS_KEY: "test-secret", S3_BUCKET: "photos", IMAGE_PUBLIC_BASE_URL: "https://images.test/photos",
    API_ADMIN_KEY: ADMIN_KEY, API_READ_KEY: READ_KEY, LOG_LEVEL: "silent", ...options.env,
  };
  const config: Config = loadConfig(env), log = createLogger(config.LOG_LEVEL), pool = createPool(config), storage = imageStorage(config);
  await migrate(pool);
  const bot = createBot({ config, pool, storage, log, interpret: options.interpret });
  const api = await createServer({ config, pool, storage, log, onUpdate: bot.handle });

  let nextUpdate = 1;
  const person = (id = OWNER, language_code = "en") => {
    const from = { id, is_bot: false, first_name: "Test", language_code }, chat = { id, type: "private" as const, first_name: "Test" };
    const message = (content: object) => ({ update_id: nextUpdate++, message: { message_id: nextUpdate, date: 1, from, chat, ...content } }) as unknown as Update;
    const answers = async (run: () => Promise<unknown>) => { const start = telegram.calls.length; await run(); return telegram.calls.slice(start).filter((call) => /^(?:send(?!ChatAction)|edit)/.test(call.method)); };
    const textOf = (sent: Sent[]) => sent.map((call) => call.text ?? call.caption ?? "").filter(Boolean).join("\n---\n").replace(/<[^>]+>/g, "");
    const photo = (label: string, extra: object = {}) => {
      const small = `small-${randomUUID()}`, large = `large-${randomUUID()}`, body = jpeg(label);
      telegram.files.set(small, jpeg(`${label}-small`)); telegram.files.set(large, body);
      return message({ photo: [{ file_id: small, width: 90, height: 90, file_size: 10 }, { file_id: large, width: 1280, height: 1280, file_size: body.length }], ...extra });
    };
    const file = (body: Buffer, mime = "image/jpeg", extra: object = {}) => { const id = `file-${randomUUID()}`; telegram.files.set(id, body); return message({ document: { file_id: id, mime_type: mime, file_size: body.length }, ...extra }); };
    return {
      message, photo, file,
      /** Sends a message and returns everything the bot said back. */
      say: async (text: string) => textOf(await answers(() => bot.handle(message({ text })))),
      send: async (...updates: Update[]) => textOf(await answers(() => Promise.all(updates.map((update) => bot.handle(update))))),
      sent: (run: () => Promise<unknown>) => answers(run),
      /** Taps the newest button with this label. */
      tap: async (label: string) => {
        const call = telegram.calls.findLast((item) => Number(item.chat_id) === id && item.reply_markup?.inline_keyboard.flat().some((button) => button.text === label));
        if (!call) throw new Error(`There is no button "${label}". Last buttons: ${telegram.calls.findLast((item) => item.reply_markup)?.reply_markup?.inline_keyboard.flat().map((button) => button.text).join(", ")}`);
        const data = call.reply_markup!.inline_keyboard.flat().find((button) => button.text === label)!.callback_data;
        const update = { update_id: nextUpdate++, callback_query: { id: String(nextUpdate), from, chat_instance: "x", data, message: { message_id: call.message_id, date: 1, chat, ...(call.text ? { text: call.text } : {}) } } } as unknown as Update;
        return textOf(await answers(() => bot.handle(update)));
      },
      buttons: () => telegram.calls.findLast((item) => Number(item.chat_id) === id && /^(send|editMessageText)/.test(item.method))?.reply_markup?.inline_keyboard.flat().map((button) => button.text) ?? [],
      toast: () => telegram.calls.findLast((item) => item.method === "answerCallbackQuery")?.text,
    };
  };
  const request = async (method: string, path: string, options: { key?: string; body?: unknown; type?: string } = {}) => {
    const response = await api.inject({ method: method as "GET", url: path, headers: { ...(options.key === "" ? {} : { authorization: `Bearer ${options.key ?? ADMIN_KEY}` }), ...(options.body !== undefined ? { "content-type": options.type ?? "application/json" } : {}) }, ...(options.body !== undefined ? { payload: options.body as object } : {}) });
    return { status: response.statusCode, body: response.body ? response.json() : null, headers: response.headers };
  };
  return {
    config, pool, storage, s3, telegram, bot, api, person, request, log,
    products: async () => (await pool.query("select p.*, c.name as category from products p left join categories c on c.id = p.category_id where deleted_at is null order by p.id")).rows,
    close: async () => { await api.close(); await pool.end(); await s3.close(); await telegram.close(); },
  };
}
export type World = Awaited<ReturnType<typeof createWorld>>;
