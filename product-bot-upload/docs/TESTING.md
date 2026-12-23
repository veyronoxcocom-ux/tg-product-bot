# Testing

## Automatic tests

```bash
npm ci
npm test
```

No accounts are needed. The tests start a real, temporary PostgreSQL and use stand-ins for Telegram and the photo storage. The whole run takes about a minute. (PostgreSQL refuses to run as root, so use a normal user.)

| File | What it proves |
|---|---|
| `nlu.test.ts` | Messages in English, Bangla and Banglish are understood correctly, including every example in the brief |
| `conversation.test.ts` | The `/add` questions in order, skipping, corrections, preview, Publish/Edit/Cancel, editing, undo, deletion only after a yes, categories, search, photos, both languages |
| `delivery.test.ts` | Strangers are refused, repeated updates are handled once, the webhook secret, order of quick messages, database and storage failures, retries |
| `api.test.ts` | Keys, create/read/update/delete, validation, search, pages, photos, CORS, rate limit |
| `operations.test.ts` | Backup and restore into an empty system, clean-up, settings, and the real program restarting in the middle of a conversation |
| `ai.test.ts` | The optional AI service, including unusable answers |

When the bot misunderstands something, add the sentence and the expected result to `cases` in `nlu.test.ts`, then adjust `src/nlu/parse.ts`.

`npm run typecheck` checks the types.

## Checklist for the real bot

The stand-ins behave like Telegram and Supabase, but they are not the real services. After deploying, go through this once. It takes about ten minutes.

1. `npm run check` reports OK on every line.
2. `/start` answers. From someone else's Telegram account it says the bot is private.
3. `/add`, answering every question. Send two photos together at the photo question. The preview shows both, with Publish, Edit and Cancel.
4. Press **Edit**, change the price, then **Publish**.
5. `Change the price to 950`, then press **Undo**.
6. A photo sent as a file, with the caption `Add a mug for 250 taka`.
7. `কালো টুপি যোগ করো, দাম ৩০০ টাকা`: the answers are in Bangla.
8. `/add`, answer two questions, restart the service in Render, then answer the third. It continues where it was.
9. `Delete a product`, choose one, press **Yes, delete**, then **Undo**.
10. Open `/v1/products` with the read key: only published products are there, and a photo's `url` opens in a browser.
11. The next day, the log says `backup finished`, and the `backups` bucket has a file under `database/`. Restore it into an empty test project once.
