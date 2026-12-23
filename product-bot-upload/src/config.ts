import { createHash } from "node:crypto";
import { z } from "zod";

const optional = z.string().trim().optional().transform((value) => value || undefined);
const url = z.string().trim().url().transform((value) => value.replace(/\/+$/, ""));
const optionalUrl = z.union([z.literal("").transform(() => undefined), url]).optional();
const apiKey = z.string().trim().min(32, "must be at least 32 characters (generate one with: openssl rand -hex 32)");

const schema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().trim().regex(/^\d+:[\w-]{30,}$/, "does not look like a token from @BotFather"),
  TELEGRAM_ALLOWED_USER_IDS: z.string().transform((value, ctx) => {
    const ids = value.split(/[\s,]+/).filter(Boolean).map(Number);
    if (!ids.length || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
      ctx.addIssue({ code: "custom", message: "must be numeric Telegram user IDs separated by commas" });
      return z.NEVER;
    }
    return new Set(ids);
  }),
  TELEGRAM_API_ROOT: url.default("https://api.telegram.org"),
  BOT_MODE: z.enum(["webhook", "polling"]).optional(),
  PUBLIC_URL: optionalUrl,
  RENDER_EXTERNAL_URL: optionalUrl,
  PORT: z.coerce.number().int().default(8080),

  DATABASE_URL: z.string().trim().regex(/^postgres(ql)?:\/\//, "must start with postgresql://"),
  DATABASE_CA_CERT: optional,

  // Photos: either Supabase Storage (these two), or any S3-compatible service (the S3_ settings).
  SUPABASE_URL: optionalUrl,
  SUPABASE_SECRET_KEY: optional,
  S3_ENDPOINT: optionalUrl,
  S3_REGION: z.string().trim().default("auto"),
  S3_ACCESS_KEY_ID: optional,
  S3_SECRET_ACCESS_KEY: optional,
  S3_BUCKET: z.string().trim().default("").transform((value) => value || "products"),
  IMAGE_PUBLIC_BASE_URL: optionalUrl,
  BACKUP_S3_BUCKET: optional,
  BACKUP_S3_ENDPOINT: optionalUrl,
  BACKUP_S3_REGION: optional,
  BACKUP_S3_ACCESS_KEY_ID: optional,
  BACKUP_S3_SECRET_ACCESS_KEY: optional,

  API_ADMIN_KEY: apiKey,
  API_READ_KEY: apiKey,
  API_ALLOWED_ORIGINS: z.string().default("").transform((value) => value.split(/[\s,]+/).filter(Boolean)),

  CURRENCY: z.string().trim().length(3).default("BDT"),
  CURRENCY_SYMBOL: z.string().trim().default("৳"),

  AI_BASE_URL: optionalUrl,
  AI_API_KEY: optional,
  AI_MODEL: optional,

  LOG_LEVEL: z.enum(["debug", "info", "warn", "error", "silent"]).default("info"),
});

const NO_PHOTO_STORAGE = "Photo storage: set SUPABASE_URL and SUPABASE_SECRET_KEY, or all of S3_ENDPOINT, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY and IMAGE_PUBLIC_BASE_URL.";

/** Where photos are kept, and the address where everyone can see them. */
function photoStorage(values: z.output<typeof schema>) {
  const { SUPABASE_URL, SUPABASE_SECRET_KEY, S3_ENDPOINT, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, IMAGE_PUBLIC_BASE_URL } = values;
  if (SUPABASE_URL || SUPABASE_SECRET_KEY) {
    if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) throw new Error("Configuration problem:\n  Set both SUPABASE_URL and SUPABASE_SECRET_KEY.");
    if (S3_ENDPOINT) throw new Error("Configuration problem:\n  Use either the SUPABASE_ settings or S3_ENDPOINT for photos, not both.");
    if (SUPABASE_SECRET_KEY.startsWith("sb_publishable_")) throw new Error("Configuration problem:\n  SUPABASE_SECRET_KEY: this is the publishable key. The secret key starts with sb_secret_.");
    return {
      imageService: { kind: "supabase" as const, url: SUPABASE_URL, secretKey: SUPABASE_SECRET_KEY },
      IMAGE_PUBLIC_BASE_URL: IMAGE_PUBLIC_BASE_URL ?? `${SUPABASE_URL}/storage/v1/object/public/${values.S3_BUCKET}`,
    };
  }
  if (!S3_ENDPOINT || !S3_ACCESS_KEY_ID || !S3_SECRET_ACCESS_KEY || !IMAGE_PUBLIC_BASE_URL) {
    throw new Error(`Configuration problem:\n  ${NO_PHOTO_STORAGE}\nSee .env.example.`);
  }
  return { imageService: { kind: "s3" as const, endpoint: S3_ENDPOINT, region: values.S3_REGION, accessKeyId: S3_ACCESS_KEY_ID, secretAccessKey: S3_SECRET_ACCESS_KEY }, IMAGE_PUBLIC_BASE_URL };
}

export type Config = ReturnType<typeof loadConfig>;

/** Reads the environment once at start. Stops with a list of every problem; values are never printed. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const result = schema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `  ${issue.path.join(".")}: ${env[String(issue.path[0])] ? issue.message : "is missing"}`);
    if (!env.SUPABASE_URL && !env.SUPABASE_SECRET_KEY && !env.S3_ENDPOINT) problems.push(`  ${NO_PHOTO_STORAGE}`);
    throw new Error(`Configuration problem:\n${problems.join("\n")}\nSee .env.example.`);
  }
  const values = result.data;
  if (values.API_ADMIN_KEY === values.API_READ_KEY) throw new Error("Configuration problem:\n  API_ADMIN_KEY and API_READ_KEY must be different.");
  const storage = photoStorage(values);
  const aiParts = [values.AI_BASE_URL, values.AI_API_KEY, values.AI_MODEL].filter(Boolean).length;
  if (aiParts > 0 && aiParts < 3) throw new Error("Configuration problem:\n  Set all of AI_BASE_URL, AI_API_KEY and AI_MODEL, or none of them.");
  const publicUrl = values.PUBLIC_URL ?? values.RENDER_EXTERNAL_URL;
  const mode = values.BOT_MODE ?? (publicUrl ? "webhook" : "polling");
  if (mode === "webhook" && !publicUrl?.startsWith("https://")) throw new Error("Configuration problem:\n  Webhook mode needs PUBLIC_URL, starting with https://.");
  return {
    ...values, ...storage, publicUrl, mode,
    /** Telegram sends this back with every webhook call, which proves the call is genuine. */
    webhookSecret: createHash("sha256").update(`webhook:${values.TELEGRAM_BOT_TOKEN}`).digest("hex"),
    ai: values.AI_BASE_URL && values.AI_API_KEY && values.AI_MODEL ? { baseUrl: values.AI_BASE_URL, apiKey: values.AI_API_KEY, model: values.AI_MODEL } : undefined,
  };
}
