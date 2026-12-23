import { createHash, timingSafeEqual } from "node:crypto";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import type { Update } from "grammy/types";
import Fastify, { type FastifyInstance, type FastifyRequest, LogController } from "fastify";
import { z } from "zod";
import * as catalog from "./catalog.js";
import type { Config } from "./config.js";
import { type Pool, inTransaction } from "./db.js";
import { type Logger, safeError } from "./log.js";
import { CatalogError, type Product, STATUSES, fieldSchemas as f } from "./product.js";
import { ImageError, MAX_IMAGES, MAX_IMAGE_BYTES, type Storage, storeImage } from "./storage.js";

type Role = "admin" | "read";
declare module "fastify" { interface FastifyRequest { role: Role | null } }

class ApiError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) { super(message); }
}

const id = z.coerce.number().int().positive().max(2_147_483_647);
const flag = z.enum(["true", "false"]).transform((value) => value === "true");
const text = z.string().trim().min(1).max(100);
const listQuery = z.strictObject({
  q: text.optional(), category: text.optional(), subcategory: text.optional(), status: z.enum(STATUSES).optional(),
  featured: flag.optional(), newArrival: flag.optional(), stock: z.enum(["in", "out", "low"]).optional(),
  minPrice: z.coerce.number().min(0).optional(), maxPrice: z.coerce.number().min(0).optional(),
  sort: z.enum(["newest", "oldest", "price_asc", "price_desc", "name"]).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1), limit: z.coerce.number().int().min(1).max(100).default(20),
});
const updateBody = z.strictObject({
  name: f.name, price: f.price, previousPrice: f.previousPrice, category: f.category, subcategory: f.subcategory, description: f.description,
  sizes: f.sizes, colors: f.colors, stock: f.stock, featured: f.featured, newArrival: f.newArrival, status: f.status,
}).partial();
const createBody = updateBody.required({ name: true, price: true });

const STATUS_FOR: Record<CatalogError["code"], number> = {
  not_found: 404, category_not_found: 404, duplicate_name: 409, duplicate_category: 409, category_in_use: 409, cannot_undo: 409,
  category_required: 422, previous_price_too_low: 422, subcategory_needs_category: 422, too_many_images: 422,
};

export async function createServer({ config, pool, storage, log, onUpdate }: { config: Config; pool: Pool; storage: Storage; log: Logger; onUpdate?: (update: Update) => Promise<void> }): Promise<FastifyInstance> {
  const app = Fastify({ loggerInstance: log as never, trustProxy: true, bodyLimit: 1024 * 1024, forceCloseConnections: "idle", logController: new LogController({ disableRequestLogging: true }) }) as unknown as FastifyInstance;
  app.decorateRequest("role", null);
  await app.register(cors, { origin: config.API_ALLOWED_ORIGINS, methods: ["GET", "POST", "PATCH", "DELETE"], allowedHeaders: ["authorization", "x-api-key", "content-type"], maxAge: 86_400 });
  await app.register(rateLimit, { global: false });

  app.addHook("onSend", async (_, reply) => { reply.header("x-content-type-options", "nosniff"); });
  app.addHook("onResponse", async (request, reply) => {
    if (request.url !== "/health") log.info({ id: request.id, method: request.method, path: request.url.split("?")[0], status: reply.statusCode, ms: Math.round(reply.elapsedTime) }, "request");
  });

  /* ---------- Errors: always { error: { code, message } } ---------- */

  app.setNotFoundHandler((_, reply) => reply.code(404).send({ error: { code: "not_found", message: "There is nothing at this address." } }));
  app.setErrorHandler((error: Error & { statusCode?: number; code?: string }, request, reply) => {
    const answer = (status: number, code: string, message: string, more = {}) => reply.code(status).send({ error: { code, message, ...more } });
    if (error instanceof ApiError) return answer(error.status, error.code, error.message);
    if (error instanceof CatalogError) return answer(STATUS_FOR[error.code], error.code, error.message, error.productId ? { productId: error.productId } : {});
    if (error instanceof ImageError) return answer(error.reason === "size" ? 413 : 415, `image_${error.reason}`, error.message);
    if (error instanceof z.ZodError) return answer(400, "invalid_request", "Some values are not valid.", { details: error.issues.map((issue) => ({ field: issue.path.join(".") || undefined, message: issue.message })) });
    if (error.statusCode === 429) return answer(429, "too_many_requests", "Too many requests. Try again in a minute.");
    if (error.statusCode && error.statusCode < 500) return answer(error.statusCode, "invalid_request", error.message);
    log.error({ id: request.id, method: request.method, path: request.url.split("?")[0], error: safeError(error) }, "Request failed");
    return answer(500, "server_error", "Something went wrong on our side.", { requestId: request.id });
  });

  /* ---------- Health and Telegram ---------- */

  app.get("/health", async (_, reply) => {
    try { await pool.query("select 1"); return { status: "ok" }; } catch { return reply.code(503).send({ status: "database unavailable" }); }
  });

  const same = (a: string, b: string) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
  if (onUpdate) app.post("/telegram/webhook", async (request, reply) => {
    if (!same(String(request.headers["x-telegram-bot-api-secret-token"] ?? ""), config.webhookSecret)) throw new ApiError(401, "unauthorized", "This address is only for Telegram.");
    await onUpdate(request.body as Update); // An error here gives a 500, and Telegram delivers the message again.
    return reply.code(200).send();
  });

  /* ---------- Products ---------- */

  await app.register(async (v1) => {
    await v1.register(rateLimit, { max: 240, timeWindow: "1 minute" });
    v1.addContentTypeParser(["image/jpeg", "image/png", "image/webp"], { parseAs: "buffer", bodyLimit: MAX_IMAGE_BYTES + 1 }, (_, body, done) => done(null, body));
    v1.addHook("onRequest", async (request) => {
      const key = /^Bearer (.+)$/i.exec(request.headers.authorization ?? "")?.[1] ?? String(request.headers["x-api-key"] ?? "");
      request.role = !key ? null : same(key, config.API_ADMIN_KEY) ? "admin" : same(key, config.API_READ_KEY) ? "read" : null;
      if (!request.role) throw new ApiError(401, "unauthorized", "Send a valid API key as: Authorization: Bearer <key>");
      if (request.method !== "GET" && request.role !== "admin") throw new ApiError(403, "forbidden", "This key can only read.");
    });

    const view = (product: Product, request: FastifyRequest) => ({
      id: product.id, name: product.name, price: product.price, previousPrice: product.previousPrice, currency: config.CURRENCY,
      category: product.category, subcategory: product.subcategory, description: product.description,
      images: product.images.map((image) => ({ id: image.id, url: `${config.IMAGE_PUBLIC_BASE_URL}/${image.storageKey}`, type: image.mime })),
      sizes: product.sizes, colors: product.colors, stock: product.stock, inStock: product.stock === null || product.stock > 0,
      featured: product.featured, newArrival: product.newArrival, ...(request.role === "admin" ? { status: product.status } : {}),
      createdAt: product.createdAt, updatedAt: product.updatedAt,
    });
    const list = async (request: FastifyRequest, extra: { q?: string } = {}) => {
      const { page, limit, ...filter } = listQuery.parse(request.query);
      // The read key belongs on a website, so it only ever sees published products.
      if (request.role === "read") filter.status = "published";
      const { products, total } = await catalog.listProducts(pool, { ...filter, ...extra }, page, limit);
      return { data: products.map((product) => view(product, request)), pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
    };
    const productId = (request: FastifyRequest) => {
      const parsed = id.safeParse((request.params as { id: string }).id);
      if (!parsed.success) throw new ApiError(400, "invalid_request", "The product ID must be a whole number.");
      return parsed.data;
    };
    const actor = "api";

    v1.get("/products", (request) => list(request));
    v1.get("/products/search", (request) => list(request, z.object({ q: text }).parse(request.query)));
    v1.get("/products/:id", async (request) => {
      const product = await catalog.getProduct(pool, productId(request));
      if (request.role === "read" && product.status !== "published") throw new CatalogError("not_found", `Product ${product.id} does not exist.`);
      return { data: view(product, request) };
    });
    v1.post("/products", async (request, reply) => {
      const body = createBody.parse(request.body ?? {});
      const { product } = await inTransaction(pool, (db) => catalog.createProduct(db, body, [], actor));
      return reply.code(201).header("location", `/v1/products/${product.id}`).send({ data: view(product, request) });
    });
    v1.patch("/products/:id", async (request) => {
      const number = productId(request), body = updateBody.parse(request.body ?? {});
      if (!Object.keys(body).length) throw new ApiError(400, "invalid_request", "Send at least one field to change.");
      const { after } = await inTransaction(pool, (db) => catalog.updateProduct(db, number, body, actor));
      return { data: view(after, request) };
    });
    v1.delete("/products/:id", async (request, reply) => {
      await inTransaction(pool, (db) => catalog.deleteProduct(db, productId(request), actor));
      return reply.code(204).send();
    });

    v1.post("/products/:id/images", { bodyLimit: MAX_IMAGE_BYTES + 1 }, async (request, reply) => {
      const number = productId(request), body = request.body;
      if (!Buffer.isBuffer(body)) throw new ApiError(415, "image_type", "Send the image itself as the body, with content-type image/jpeg, image/png or image/webp.");
      const product = await catalog.getProduct(pool, number);
      if (product.images.length >= MAX_IMAGES) throw new CatalogError("too_many_images", `A product can have at most ${MAX_IMAGES} photos.`);
      const image = await storeImage(storage, body);
      try {
        const { after } = await inTransaction(pool, async (db) => catalog.addImages(db, number, [await catalog.addImageRecord(db, image, null)], actor));
        return await reply.code(201).send({ data: view(after, request) });
      } catch (error) {
        await storage.remove(image.key).catch(() => {});
        throw error;
      }
    });
    v1.delete("/products/:id/images/:imageId", async (request, reply) => {
      await inTransaction(pool, (db) => catalog.removeImage(db, productId(request), (request.params as { imageId: string }).imageId, actor));
      return reply.code(204).send();
    });

    v1.get("/categories", async (request) => {
      const all = await catalog.listCategories(pool, request.role === "read" ? "published" : undefined);
      const visible = (item: catalog.Category) => request.role === "admin" || item.products > 0;
      return { data: all.filter((item) => item.parentId === null && visible(item)).map(({ id, name, products }) => ({
        id, name, products, subcategories: all.filter((child) => child.parentId === id && visible(child)).map((child) => ({ id: child.id, name: child.name, products: child.products })),
      })) };
    });
  }, { prefix: "/v1" });
  return app;
}
