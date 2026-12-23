import { Api, GrammyError, HttpError, InlineKeyboard, InputFile } from "grammy";
import type { Message, Update } from "grammy/types";
import { addImageRecord } from "../catalog.js";
import type { Config } from "../config.js";
import { type Pool, inTransaction, isLostConnection } from "../db.js";
import { type Logger, safeError } from "../log.js";
import type { Interpreter } from "../nlu/ai.js";
import { understand } from "../nlu/parse.js";
import type { ProductImage } from "../product.js";
import { ImageError, MAX_IMAGE_BYTES, type Storage, type StoredImage, storeImage } from "../storage.js";
import { type Context, type Input, type Outcome, type Reply, converse } from "./conversation.js";
import type { State } from "./state.js";
import { TEXTS } from "./texts.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Photos of one album arrive as separate updates. Wait this long after the last one, then treat them as one message. */
const ALBUM_GAP = 1200;
const ALLOWED_UPDATES = ["message", "callback_query"] as const;

interface Incoming { messages: Message[]; updateIds: number[] }
interface Album extends Incoming { settle: () => void; settled: Promise<void>; timer: NodeJS.Timeout }

export type Bot = ReturnType<typeof createBot>;

export function createBot({ config, pool, storage, log, interpret }: { config: Config; pool: Pool; storage: Storage; log: Logger; interpret?: Interpreter }) {
  const api = new Api(config.TELEGRAM_BOT_TOKEN, { apiRoot: config.TELEGRAM_API_ROOT, timeoutSeconds: 60 });
  // Telegram asks to wait when messages are sent too fast, and connections sometimes drop.
  api.config.use(async (previous, method, payload, signal) => {
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await previous(method, payload, signal);
        const wait = result.ok ? 0 : result.error_code === 429 ? (result.parameters?.retry_after ?? 1) : result.error_code >= 500 ? attempt : 0;
        if (!wait || attempt >= 3 || wait > 30 || method === "getUpdates") return result;
        await sleep(wait * 1000);
      } catch (error) {
        if (attempt >= 3 || method === "getUpdates" || !(error instanceof HttpError)) throw error;
        await sleep(attempt * 500);
      }
    }
  });

  /* ---------- One person's messages are handled one after another ---------- */

  const queues = new Map<number, Promise<unknown>>();
  function enqueue<T>(userId: number, run: () => Promise<T>): Promise<T> {
    const next = (queues.get(userId) ?? Promise.resolve()).then(run, run);
    const settled = next.catch(() => {}).then(() => { if (queues.get(userId) === settled) queues.delete(userId); });
    queues.set(userId, settled);
    return next;
  }

  const albums = new Map<string, Album>();
  /** Handles one update. Rejects only when the database is unreachable, so the update can be delivered again. */
  async function handle(update: Update): Promise<void> {
    const from = update.message?.from ?? update.callback_query?.from;
    const chat = update.message?.chat ?? update.callback_query?.message?.chat;
    if (!from || !chat || chat.type !== "private") return;
    if (!config.TELEGRAM_ALLOWED_USER_IDS.has(from.id)) return refuse(update, from);

    const message = update.message;
    if (message?.media_group_id) {
      const id = `${chat.id}:${message.media_group_id}`, open = albums.get(id);
      if (open) {
        open.messages.push(message);
        open.updateIds.push(update.update_id);
        open.timer.refresh();
        return open.settled;
      }
      let settle = () => {};
      const waiting = new Promise<void>((resolve) => { settle = resolve; });
      const album: Album = { messages: [message], updateIds: [update.update_id], settle, settled: waiting, timer: setTimeout(settle, ALBUM_GAP) };
      const done = enqueue(from.id, async () => { await waiting; albums.delete(id); await respond(from, chat.id, album); });
      album.settled = done;
      albums.set(id, album);
      return done;
    }
    return enqueue(from.id, () => respond(from, chat.id, { messages: message ? [message] : [], updateIds: [update.update_id] }, update.callback_query));
  }

  const refused = new Map<number, number>();
  async function refuse(update: Update, from: { id: number; language_code?: string }) {
    if (update.callback_query || Date.now() - (refused.get(from.id) ?? 0) < 60_000) return;
    if (refused.size > 5000) refused.clear();
    refused.set(from.id, Date.now());
    log.warn({ userId: from.id }, "Message from someone who is not on the allowed list");
    await api.sendMessage(from.id, TEXTS[from.language_code?.startsWith("bn") ? "bn" : "en"].private(from.id), { parse_mode: "HTML" }).catch(() => {});
  }

  /* ---------- Understanding and answering ---------- */

  async function respond(from: { id: number; language_code?: string }, chatId: number, incoming: Incoming, tap?: Update["callback_query"]) {
    const { updateIds } = incoming;
    const pressed = tap?.message && "text" in tap.message ? tap.message : undefined;
    const uploaded: StoredImage[] = [];
    try {
      const seen = await pool.query<{ update_id: number }>("select update_id from processed_updates where update_id = any($1::bigint[])", [updateIds]);
      if (seen.rowCount === updateIds.length) return;
      const photos = await receivePhotos(incoming.messages, chatId, uploaded);
      const command = !tap && incoming.messages[0]?.text ? await askOutside(from.id, incoming.messages[0].text, chatId) : undefined;

      const outcome = await inTransaction(pool, async (db): Promise<Outcome | null> => {
        const fresh = await db.query("insert into processed_updates (update_id) select unnest($1::bigint[]) on conflict do nothing returning update_id", [updateIds]);
        if (!fresh.rowCount) return null;
        await db.query("insert into conversations (user_id) values ($1) on conflict do nothing", [from.id]);
        const state = (await db.query<{ state: State }>("select state from conversations where user_id = $1 for update", [from.id])).rows[0]!.state;
        let input: Input;
        if (tap) input = { type: "button", data: tap.data ?? "" };
        else if (photos) {
          const images = [];
          for (const { image, fileId } of photos.received) images.push({ id: await addImageRecord(db, image, fileId), sha256: image.sha256 });
          input = { type: "photos", images, caption: incoming.messages.find((message) => message.caption)?.caption, problem: photos.problem };
        } else if (incoming.messages[0]?.text) input = { type: "text", text: incoming.messages[0].text, command };
        else input = { type: "other" };
        const context: Context = { db, actor: `telegram:${from.id}`, currency: config.CURRENCY_SYMBOL, userLanguage: from.language_code };
        const result = await converse(context, state, input);
        await db.query("update conversations set state = $2, updated_at = now() where user_id = $1", [from.id, result.state]);
        return result;
      });
      if (!outcome) return void await discard(uploaded);
      uploaded.length = 0;
      if (tap) await api.answerCallbackQuery(tap.id, outcome.toast ? { text: outcome.toast } : {}).catch(() => {}); // Fails harmlessly when the tap is old.
      if (tap?.message && outcome.clearButtons) await api.editMessageReplyMarkup(chatId, tap.message.message_id).catch(() => {});
      for (const reply of outcome.replies) await send(chatId, reply, pressed?.message_id);
    } catch (error) {
      await discard(uploaded);
      if (isLostConnection(error)) throw error;
      const reference = updateIds[0]!.toString(36).toUpperCase();
      log.error({ reference, userId: from.id, error: safeError(error) }, "Could not handle a message");
      if (tap) await api.answerCallbackQuery(tap.id).catch(() => {});
      await pool.query("insert into processed_updates (update_id) select unnest($1::bigint[]) on conflict do nothing", [updateIds]).catch(() => {});
      await api.sendMessage(chatId, TEXTS[from.language_code?.startsWith("bn") ? "bn" : "en"].failed(reference)).catch(() => {});
    }
  }

  async function askOutside(userId: number, text: string, chatId: number) {
    if (!interpret || text.startsWith("/")) return undefined;
    const categories = (await pool.query<{ name: string }>("select name from categories where parent_id is null order by name")).rows.map((row) => row.name);
    const said = understand(text, categories);
    if (said.intent !== "unknown" || said.text.split(/\s+/).length < 3) return undefined;
    const state = (await pool.query<{ state: State }>("select state from conversations where user_id = $1", [userId])).rows[0]?.state;
    if (state?.step || state?.draft?.asking) return undefined; // An answer to an open question.
    await api.sendChatAction(chatId, "typing").catch(() => {});
    const focus = state?.focus ? (await pool.query<{ name: string }>("select name from products where id = $1", [state.focus.id])).rows[0]?.name : undefined;
    return interpret(text, categories, state?.draft?.fields.name ?? focus ?? "");
  }

  /* ---------- Photos ---------- */

  async function receivePhotos(messages: Message[], chatId: number, uploaded: StoredImage[]) {
    const files = messages.flatMap((message) => {
      const photo = message.photo?.at(-1); // The largest size Telegram has.
      if (photo) return [{ id: photo.file_id, size: photo.file_size ?? 0, reuse: true, image: true }];
      return message.document ? [{ id: message.document.file_id, size: message.document.file_size ?? 0, reuse: false, image: message.document.mime_type?.startsWith("image/") ?? false }] : [];
    });
    if (!files.length) return null;
    await api.sendChatAction(chatId, "upload_photo").catch(() => {});
    let problem: "type" | "size" | "failed" | undefined;
    const results = await Promise.all(files.map(async (file) => {
      if (!file.image) { problem = "type"; return null; }
      if (file.size > MAX_IMAGE_BYTES) { problem = "size"; return null; }
      try {
        const image = await storeImage(storage, await download(file.id));
        uploaded.push(image);
        return { image, fileId: file.reuse ? file.id : null };
      } catch (error) {
        problem = error instanceof ImageError ? error.reason : "failed";
        if (problem === "failed") log.error({ error: safeError(error) }, "Could not save a photo");
        return null;
      }
    }));
    return { received: results.filter((result) => result !== null), problem };
  }

  async function download(fileId: string): Promise<Uint8Array> {
    const { file_path } = await api.getFile(fileId);
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await fetch(`${config.TELEGRAM_API_ROOT}/file/bot${config.TELEGRAM_BOT_TOKEN}/${file_path}`, { signal: AbortSignal.timeout(30_000) });
        if (!response.ok) throw new Error(`Telegram file download failed with ${response.status}`);
        return new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        if (attempt >= 3) throw error;
        await sleep(attempt * 500);
      }
    }
  }

  const discard = (images: StoredImage[]) => Promise.all(images.splice(0).map((image) => storage.remove(image.key).catch((error: unknown) => log.warn({ error: safeError(error), key: image.key }, "Could not remove an unused photo"))));

  /* ---------- Sending ---------- */

  const visibleLength = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&(?:amp|lt|gt);/g, "&").length;

  async function send(chatId: number, reply: Reply, pressedId?: number): Promise<void> {
    const keyboard = reply.buttons?.length ? InlineKeyboard.from(reply.buttons.map((row) => row.map((item) => InlineKeyboard.text(item.text, item.data)))) : undefined;
    const options = { parse_mode: "HTML" as const, reply_markup: keyboard, link_preview_options: { is_disabled: true } };
    try {
      if (reply.edit && pressedId) {
        try { await api.editMessageText(chatId, pressedId, reply.text, options); return; } catch (error) {
          if (error instanceof GrammyError && error.description.includes("not modified")) return;
        }
      }
      const photos = reply.photos ?? [];
      if (photos.length === 1 && visibleLength(reply.text) <= 1024) {
        if (await sendPhotos(chatId, photos, { caption: reply.text, parse_mode: "HTML", reply_markup: keyboard })) return;
      } else if (photos.length) await sendPhotos(chatId, photos);
      await api.sendMessage(chatId, reply.text, options);
    } catch (error) {
      // The change itself is already saved; only the answer could not be delivered.
      log.error({ error: safeError(error) }, "Could not send a reply");
    }
  }

  /** Reuses Telegram's own copy when there is one, otherwise sends the stored original. Returns false if neither works. */
  async function sendPhotos(chatId: number, photos: ProductImage[], options: Parameters<Api["sendPhoto"]>[2] = {}): Promise<boolean> {
    for (const fromStorage of [false, true]) {
      try {
        const media = await Promise.all(photos.map(async (photo) => {
          if (photo.telegramFileId && !fromStorage) return photo.telegramFileId;
          const bytes = await storage.get(photo.storageKey);
          if (!bytes) throw new Error(`Photo ${photo.storageKey} is missing from storage`);
          return new InputFile(bytes, photo.storageKey.split("/").at(-1));
        }));
        const sent = media.length === 1 ? [await api.sendPhoto(chatId, media[0]!, options)] : await api.sendMediaGroup(chatId, media.map((item) => ({ type: "photo", media: item })));
        for (const [i, photo] of photos.entries()) {
          const fileId = (sent[i] as Message.PhotoMessage | undefined)?.photo?.at(-1)?.file_id;
          if (fileId && typeof media[i] !== "string") await pool.query("update product_images set telegram_file_id = $2 where id = $1", [photo.id, fileId]).catch(() => {});
        }
        return true;
      } catch (error) {
        log.warn({ error: safeError(error), fromStorage }, "Could not show product photos");
        if (photos.every((photo) => !photo.telegramFileId)) return false;
      }
    }
    return false;
  }

  /* ---------- Connecting to Telegram ---------- */

  let stopping: AbortController | undefined;
  let polling: Promise<void> | undefined;

  async function poll(signal: AbortSignal) {
    let offset = 0, failures = 0;
    while (!signal.aborted) {
      try {
        const updates = await api.getUpdates({ offset, timeout: 30, allowed_updates: ALLOWED_UPDATES }, signal as never);
        await Promise.all(updates.map(handle)); // Must succeed before Telegram is told they were received.
        if (updates.length) offset = updates.at(-1)!.update_id + 1;
        failures = 0;
      } catch (error) {
        if (signal.aborted) break;
        failures++;
        log.warn({ error: safeError(error), failures }, "Could not get messages from Telegram; trying again");
        await sleep(Math.min(30_000, 500 * 2 ** failures));
      }
    }
    if (offset) await api.getUpdates({ offset, limit: 1, timeout: 0 }).catch(() => {}); // Confirms the last batch.
  }

  return {
    api, handle,
    /** Registers the commands and starts receiving messages. */
    async start(): Promise<{ username?: string }> {
      const me = await api.getMe();
      for (const language of ["en", "bn"] as const) {
        const { menu } = TEXTS[language];
        const commands = (["add", "products", "search", "edit", "delete", "categories", "stats", "cancel", "language", "start"] as const).map((command) => ({ command, description: menu[command] }));
        await api.setMyCommands(commands, { scope: { type: "all_private_chats" }, ...(language === "bn" ? { language_code: "bn" as const } : {}) });
      }
      if (config.mode === "webhook") {
        await api.setWebhook(`${config.publicUrl}/telegram/webhook`, { secret_token: config.webhookSecret, allowed_updates: ALLOWED_UPDATES, max_connections: 20 });
      } else {
        await api.deleteWebhook();
        stopping = new AbortController();
        polling = poll(stopping.signal);
      }
      return me;
    },
    /** Stops receiving and finishes what is being handled. */
    async stop() {
      stopping?.abort();
      for (const album of albums.values()) album.settle();
      await Promise.race([Promise.all([polling, ...queues.values()]), sleep(15_000)]);
    },
  };
}
