import { pino } from "pino";

export function createLogger(level: string) {
  return pino({
    level,
    redact: { paths: ["req.headers.authorization", 'req.headers["x-api-key"]', 'req.headers["x-telegram-bot-api-secret-token"]'], censor: "[hidden]" },
  });
}
export type Logger = ReturnType<typeof createLogger>;

/** Removes the bot token from a message. Telegram file links contain it. */
export const hideToken = (text: string) => text.replace(/\d{5,}:[\w-]{30,}/g, "[token]");
export const safeError = (error: unknown) => {
  const { message, stack, code } = error instanceof Error ? (error as Error & { code?: string }) : { message: String(error), stack: undefined, code: undefined };
  return { message: hideToken(message), code, stack: stack && hideToken(stack) };
};
