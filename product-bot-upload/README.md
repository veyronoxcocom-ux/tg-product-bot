# Product bot

A private Telegram assistant that manages a product catalogue by conversation, in English, Bangla and Banglish, with a REST API for a future website.

| Document | About |
|---|---|
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Going live step by step, costs, backup and recovery |
| [docs/API.md](docs/API.md) | REST API |
| [docs/TESTING.md](docs/TESTING.md) | Automatic tests and a checklist for the real bot |

## Talking to it

Write normally. It only asks for what is missing.

- `Add a black hoodie for 1200 taka, sizes M L XL, 20 in stock`
- `Change the price to 950` (the product you were just talking about)
- `Black hoodie stock 15`, `sold 2`, `add 5 more`
- `Old price 1500`, `add colour red`, `make it featured`
- `Show products in the clothing category`, `show hoodies under 1000`, `which products are out of stock?`
- `কালো হুডির দাম ৯৫০ করো`, `black hoodie er stock 15 koro`
- A photo with a caption, an album, or a whole product post pasted as one message

| Command | |
|---|---|
| `/start` | Introduction and help |
| `/add` | Add a product |
| `/products` | All products (`/products clothing` for one category) |
| `/search` | Search by name, category, colour or description |
| `/edit`, `/delete` | Choose a product, or name it: `/edit black hoodie` |
| `/categories` | View, add, rename and delete categories and subcategories |
| `/stats` | Statistics |
| `/language` | English or Bangla. Otherwise it answers in the language you write in |
| `/cancel` | Stop the current step |

**Rules.** Name, price and category are required to publish; everything else can be skipped. Nothing is saved until you press Publish or write "save as draft". Publishing and deleting always ask first. Other changes happen at once and have an Undo button. Two products cannot have the same name, even with different capitals, spaces or hyphens. A deleted product is erased for good after 30 days.

**Photos.** Up to 10 per product, 15 MB each, JPEG, PNG or WebP. Files are stored exactly as received. Telegram itself shrinks photos sent the normal way, so send them **as a file** to keep full quality.

## How it is built

```
 You ── Telegram ──► /telegram/webhook ─┐
                                        ├─ one Node.js service ─► PostgreSQL   products, categories, history,
 Future website ───► /v1/products ──────┘                                      unfinished conversations
                                                              ─► Storage       photos
                                                              ─► Private store daily backups
```

**One small service.** The bot and the API share the same rules and database, so they cannot disagree. A single shop does not need a queue, a cache or separate services.

**PostgreSQL**, because products, categories and stock are related data. The database itself refuses duplicate names, negative stock and published products without a category. Conversations are stored here too, so a restart in the middle of adding a product loses nothing.

**Supabase Storage, or any S3-compatible storage,** for photos: it is durable and gives each photo a public address for a website. Cloudflare R2, AWS and others also work, so you can move.

**Language understanding is built in**, so it is free, immediate and private. An AI service can be added in the settings for unusual sentences. Its changes are always shown to you before they are made.

| Path | |
|---|---|
| `src/nlu/` | Turns a message into a command |
| `src/bot/conversation.ts` | What to ask, say and do. Knows nothing about Telegram |
| `src/bot/telegram.ts` | Receiving, photos, sending, retries |
| `src/bot/texts.ts` | Every sentence, in both languages |
| `src/catalog.ts` | All product queries and rules |
| `src/api.ts` | REST API |
| `src/backup.ts`, `src/housekeeping.ts` | Backup, restore, daily clean-up |
| `migrations/` | Database schema. New numbered files are applied at start |

## Security

- Only the Telegram IDs in `TELEGRAM_ALLOWED_USER_IDS` can use the bot, and only in a private chat.
- The webhook accepts only calls that carry a secret derived from your bot token.
- Secrets live in environment variables. They are not printed when a setting is wrong, and the bot token is removed from logged errors.
- All queries are parameterised. Row level security closes the tables to Supabase's public API.
- The database connection is encrypted. Set `DATABASE_CA_CERT` to verify the server's identity as well.
- Every change is recorded with who made it, in `product_changes`.

## Running it on your computer

You need Node.js 20 or newer, a PostgreSQL 15+ database and photo storage (the free Supabase project from the deployment guide works for both).

```bash
npm ci
cp .env.example .env      # fill it in; leave PUBLIC_URL empty
npm run build
node --env-file=.env dist/cli/check.js    # tries every connection
npm run dev
```

Use a separate test bot from @BotFather. A token works in one place at a time, so running the live bot's token here would disconnect the live bot.

A [Dockerfile](Dockerfile) is included for hosts that run containers.
