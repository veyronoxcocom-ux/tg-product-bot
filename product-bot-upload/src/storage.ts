import { createHash, randomUUID } from "node:crypto";
import { AwsClient } from "aws4fetch";
import type { Config } from "./config.js";

export interface Storage {
  put(key: string, body: Uint8Array, type: string): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  remove(key: string): Promise<void>;
}

interface Bucket { endpoint: string; region: string; accessKeyId: string; secretAccessKey: string; bucket: string }

/** Works with any S3-compatible service: Supabase Storage, Cloudflare R2, AWS S3, MinIO. */
export function createStorage({ endpoint, region, accessKeyId, secretAccessKey, bucket }: Bucket): Storage {
  const client = new AwsClient({ accessKeyId, secretAccessKey, region, service: "s3", retries: 2 });
  const address = (key: string) => `${endpoint}/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
  const send = async (key: string, init: RequestInit) => {
    const response = await client.fetch(address(key), { ...init, signal: AbortSignal.timeout(30_000) });
    if (response.ok || (response.status === 404 && init.method !== "PUT")) return response;
    throw new Error(`Storage ${init.method} failed with ${response.status}: ${(await response.text()).slice(0, 300)}`);
  };
  return {
    put: async (key, body, type) => {
      await send(key, { method: "PUT", body: body as Uint8Array<ArrayBuffer>, headers: { "content-type": type, ...(type.startsWith("image/") ? { "cache-control": "public, max-age=31536000, immutable" } : {}) } });
    },
    get: async (key) => {
      const response = await send(key, { method: "GET" });
      return response.ok ? new Uint8Array(await response.arrayBuffer()) : null;
    },
    remove: async (key) => { await send(key, { method: "DELETE" }); },
  };
}

/** Supabase Storage through its own API, which needs only the project address and the secret key. */
export function createSupabaseStorage({ url, secretKey, bucket }: { url: string; secretKey: string; bucket: string }): Storage {
  const send = async (key: string, init: RequestInit): Promise<Response | null> => {
    const address = `${url}/storage/v1/object/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
    for (let attempt = 0; ; attempt++) {
      const wait = () => new Promise((resolve) => setTimeout(resolve, 300 * 2 ** attempt));
      let response: Response;
      try {
        response = await fetch(address, { ...init, headers: { apikey: secretKey, authorization: `Bearer ${secretKey}`, ...init.headers }, signal: AbortSignal.timeout(30_000) });
      } catch (error) { if (attempt < 2) { await wait(); continue; } throw error; }
      if (response.ok) return response;
      const text = await response.text();
      if ((response.status >= 500 || response.status === 429) && attempt < 2) { await wait(); continue; }
      // A missing file is reported as status 400 with 404 inside; a missing bucket looks the same but is a real problem.
      if (init.method !== "POST" && /"(?:NoSuchKey|not_found)"|Object not found/i.test(text) && !/bucket/i.test(text)) return null;
      throw new Error(`Storage ${init.method} failed with ${response.status}: ${text.slice(0, 300)}`);
    }
  };
  return {
    put: async (key, body, type) => {
      await send(key, { method: "POST", body: body as Uint8Array<ArrayBuffer>, headers: { "content-type": type, "x-upsert": "true", "cache-control": type.startsWith("image/") ? "public, max-age=31536000, immutable" : "no-store" } });
    },
    get: async (key) => {
      const response = await send(key, { method: "GET" });
      return response && new Uint8Array(await response.arrayBuffer());
    },
    remove: async (key) => { await send(key, { method: "DELETE" }); },
  };
}

const storageIn = ({ imageService: service }: Config, bucket: string) =>
  service.kind === "supabase" ? createSupabaseStorage({ ...service, bucket }) : createStorage({ ...service, bucket });

export const imageStorage = (config: Config) => storageIn(config, config.S3_BUCKET);

/** The same service as the photos, unless BACKUP_S3_ENDPOINT names another one. */
export function backupStorage(config: Config): Storage | undefined {
  const { BACKUP_S3_BUCKET: bucket, BACKUP_S3_ENDPOINT: endpoint, imageService } = config;
  if (!bucket) return undefined;
  const photos = imageService.kind === "s3" ? imageService : undefined;
  if (!endpoint && !photos) return storageIn(config, bucket);
  const accessKeyId = config.BACKUP_S3_ACCESS_KEY_ID ?? photos?.accessKeyId, secretAccessKey = config.BACKUP_S3_SECRET_ACCESS_KEY ?? photos?.secretAccessKey;
  if (!accessKeyId || !secretAccessKey) throw new Error("Configuration problem:\n  BACKUP_S3_ENDPOINT also needs BACKUP_S3_ACCESS_KEY_ID and BACKUP_S3_SECRET_ACCESS_KEY.");
  return createStorage({ endpoint: endpoint ?? photos!.endpoint, region: config.BACKUP_S3_REGION ?? photos?.region ?? "auto", bucket, accessKeyId, secretAccessKey });
}

/* ---------- Images ---------- */

export const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
export const MAX_IMAGES = 10;

/** Decides the type from the file's own bytes; names and headers can be wrong. */
export function imageType(bytes: Uint8Array): { mime: string; extension: string } | null {
  const text = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { mime: "image/jpeg", extension: "jpg" };
  if (text(1, 4) === "PNG" && bytes[0] === 0x89) return { mime: "image/png", extension: "png" };
  if (text(0, 4) === "RIFF" && text(8, 12) === "WEBP") return { mime: "image/webp", extension: "webp" };
  return null;
}

export class ImageError extends Error {
  constructor(public readonly reason: "type" | "size") { super(reason === "type" ? "Only JPEG, PNG and WebP images are accepted." : "The image is larger than 15 MB."); }
}

/** Stores the file exactly as received, with no resizing or recompression. */
export async function storeImage(storage: Storage, bytes: Uint8Array) {
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw new ImageError("size");
  const type = imageType(bytes);
  if (!type) throw new ImageError("type");
  const key = `products/${new Date().getUTCFullYear()}/${randomUUID()}.${type.extension}`;
  await storage.put(key, bytes, type.mime);
  return { key, mime: type.mime, bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
}
export type StoredImage = Awaited<ReturnType<typeof storeImage>>;
