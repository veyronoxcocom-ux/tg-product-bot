import * as catalog from "../catalog.js";
import type { Db } from "../db.js";
import { type Command, type Language, type Understood, understand, withoutSuffix } from "../nlu/parse.js";
import { capitalize, normalize, rx } from "../nlu/words.js";
import { CatalogError, type Field, type Fields, type Product, type ProductImage, type Status } from "../product.js";
import { MAX_IMAGES } from "../storage.js";
import { readAnswer, validate } from "./answers.js";
import { type Change, type Draft, type PickAction, type State, newDraft, newToken } from "./state.js";
import { type Dictionary, type EditField, TEXTS, esc } from "./texts.js";

export interface Button { text: string; data: string }
export interface Reply {
  text: string; buttons?: Button[][]; photos?: ProductImage[];
  /** Replace the message whose button was tapped instead of sending a new one. */
  edit?: boolean;
}
export type Input =
  | { type: "text"; text: string; command?: Command | null }
  | { type: "photos"; images: { id: string; sha256: string }[]; caption?: string; problem?: "type" | "size" | "failed" }
  | { type: "button"; data: string }
  | { type: "other" };
export interface Context { db: Db; actor: string; currency: string; userLanguage?: string; now?: number }
export interface Outcome { state: State; replies: Reply[]; toast?: string; clearButtons?: boolean }

const FLOW: EditField[] = ["name", "price", "category", "sizes", "images", "description", "stock", "featured"];
const EXTRA: EditField[] = ["previousPrice", "subcategory", "colors", "newArrival"];
const EDITABLE: EditField[] = ["name", "price", "previousPrice", "category", "subcategory", "sizes", "colors", "stock", "featured", "newArrival", "description", "images"];
const REQUIRED: EditField[] = ["name", "price", "category"];
const YES_NO: EditField[] = ["featured", "newArrival"];
const FREE_TEXT: EditField[] = ["category", "subcategory", "sizes", "colors"];
const PAGE = 8;
/** How long "it" and "the price" keep meaning the last product. After that the bot asks which one. */
const FOCUS_FOR = 6 * 3600_000;
const IT = rx("«(?:it|this|that|this one|that one|last one|eta|ota|এটা|এটি|এটার|ওটা|ওটার)»");
const LOOK_UP = rx("«(?:products?|items|প্রোডাক্ট|প্রোডাক্টগুলো|পণ্য)»");
const REPLACE = rx("«(?:replace|change|update|new|বদলাও|বদলে|পরিবর্তন|চেঞ্জ|bodlao|bodle)»");

const chunk = <T,>(items: T[], size: number) => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, i * size + size));
const short = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const empty = (value: unknown) => value === undefined || value === null || value === "" || (Array.isArray(value) && !value.length);
const differs = (a: unknown, b: unknown) => JSON.stringify(a ?? null) !== JSON.stringify(b ?? null);
const plainName = (name: string) => normalize(name).toLowerCase().replace(/[\s\-_.,'"!?()/]+/g, "");
const tidyName = (name: string) => (name === name.toLowerCase() ? capitalize(name) : name);
const fieldsOf = (product: Product): Fields => ({ ...product, category: product.category?.name, subcategory: product.subcategory?.name ?? null });

/** Handles one message or button tap: reads the state, changes the catalogue, and returns what to say. */
export async function converse(context: Context, before: State, input: Input): Promise<Outcome> {
  const turn = new Turn(context, structuredClone(before));
  try {
    await turn.run(input);
  } catch (error) {
    if (!(error instanceof CatalogError)) throw error;
    turn.say(turn.t.errors[error.code], error.productId ? [[turn.button(turn.t.btn.openIt, `p:${error.productId}:open`)]] : undefined);
  }
  return { state: turn.state, replies: turn.replies, toast: turn.toast, clearButtons: turn.clearButtons };
}

class Turn {
  replies: Reply[] = [];
  toast?: string;
  clearButtons = false;
  t: Dictionary;
  private now: number;
  private names?: string[];

  constructor(private readonly context: Context, public state: State) {
    this.now = context.now ?? Date.now();
    this.t = TEXTS[this.language()];
  }

  /* ---------- Small helpers ---------- */

  private language(): Language { return this.state.language ?? this.state.lastLanguage ?? (this.context.userLanguage?.startsWith("bn") ? "bn" : "en"); }
  private hear(said: Understood) { if (said.language) { this.state.lastLanguage = said.language; this.t = TEXTS[this.language()]; } }
  say(text: string, buttons?: Button[][], extra: Partial<Reply> = {}) { this.replies.push({ text, buttons: buttons?.filter((row) => row.length), ...extra }); }
  button(text: string, data: string): Button { return { text: short(text, 40), data }; }
  private money(value: number) { return `${this.context.currency}${value.toLocaleString("en-US", { maximumFractionDigits: 2 })}`; }
  private get db() { return this.context.db; }
  private async categoryNames() { return (this.names ??= [...new Set((await catalog.listCategories(this.db)).filter((item) => item.parentId === null).map((item) => item.name))]); }
  private focusOn(id: number) { this.state.focus = { id, at: this.now }; }
  private focus() { return this.state.focus && this.now - this.state.focus.at < FOCUS_FOR ? this.state.focus.id : undefined; }

  /** Runs a change so that a refused one leaves nothing half done. */
  private async write<T>(run: () => Promise<T>): Promise<T> {
    this.names = undefined;
    await this.db.query("savepoint change");
    try { return await run(); } catch (error) {
      if (error instanceof CatalogError) await this.db.query("rollback to savepoint change");
      throw error;
    }
  }

  private value(field: EditField | "status", source: Fields & { images?: unknown[] }): string {
    const raw: unknown = source[field];
    if (field === "images") return String((raw as unknown[] | undefined)?.length || this.t.none);
    if (field === "stock") return raw === null ? this.t.stock(null) : raw === undefined ? this.t.none : String(raw);
    if (empty(raw)) return this.t.none;
    if (typeof raw === "boolean") return raw ? this.t.yes : this.t.no;
    if (field === "price" || field === "previousPrice") return this.money(raw as number);
    if (field === "status") return this.t.statuses[raw as Status];
    return Array.isArray(raw) ? raw.join(", ") : String(raw);
  }

  /** The product as text. Used for the preview and for looking at a saved product. */
  private card(fields: Fields, id?: number): string {
    const { labels } = this.t, line = (field: EditField | "status") => `${labels[field]}: ${esc(this.value(field, fields))}`;
    const lines = [`<b>${esc(fields.name ?? "")}</b>`];
    lines.push(`${labels.price}: ${this.money(fields.price ?? 0)}${fields.previousPrice ? ` (${this.t.was(this.money(fields.previousPrice))})` : ""}`);
    if (fields.category) lines.push(`${labels.category}: ${esc(fields.category)}${fields.subcategory ? ` › ${esc(fields.subcategory)}` : ""}`);
    if (!empty(fields.sizes)) lines.push(line("sizes"));
    if (!empty(fields.colors)) lines.push(line("colors"));
    if (!empty(fields.stock)) lines.push(line("stock"));
    if (fields.featured) lines.push(line("featured"));
    if (fields.newArrival) lines.push(line("newArrival"));
    if (id) lines.push(`${line("status")} · #${id}`);
    if (fields.description) lines.push("", esc(fields.description));
    return lines.join("\n");
  }

  /* ---------- Entry ---------- */

  async run(input: Input) {
    if (input.type === "text") return this.onText(input.text, input.command);
    if (input.type === "photos") return this.onPhotos(input);
    if (input.type === "button") return this.onButton(input.data);
    this.say(this.t.notAPhoto);
  }

  private async onText(text: string, aiCommand?: Command | null) {
    const slash = text.trim().match(/^\/(\w+)(?:@\w+)?(?:\s+([\s\S]+))?$/);
    if (slash) return this.onSlash(slash[1]!.toLowerCase(), slash[2]?.trim());
    const said = understand(text, await this.categoryNames());
    this.hear(said);
    if (this.state.step && await this.answerStep(text, said)) return;
    if (this.state.draft && await this.answerDraft(text, said)) return;
    await this.obey(said, text, aiCommand);
  }

  private welcome() { this.say(`${this.t.welcome}\n\n${this.t.help}`, [[this.button(this.t.btn.add, "m:add"), this.button(this.t.btn.products, "m:products")]]); return this.remind(); }

  private async onSlash(name: string, rest?: string) {
    if (name !== "cancel") this.state.step = undefined;
    const names = await this.categoryNames();
    switch (name) {
      case "start": return this.welcome();
      case "help": this.say(this.t.help); return this.remind();
      case "add": {
        const said = rest ? understand(`add ${rest}`, names) : null;
        return this.startAdd(said?.intent === "add" ? said.fields : {});
      }
      case "products": {
        const known = names.find((item) => item.toLowerCase() === rest?.toLowerCase());
        const said = rest && !known ? understand(`show ${rest}`, names) : null;
        return this.list(known ? { category: known } : said?.intent === "list" ? said.filter : rest ? { q: rest } : {});
      }
      case "search": {
        if (!rest) { this.state.step = { kind: "search" }; return this.say(this.t.searchFor); }
        const said = understand(`find ${rest}`, names);
        return this.list(said.intent === "list" ? said.filter : { q: rest });
      }
      case "edit": return rest ? this.act("edit", rest) : this.pick("edit");
      case "delete": return rest ? this.act("delete", rest) : this.pick("delete");
      case "categories": return this.categories();
      case "stats": await this.stats(); return this.remind();
      case "language": return this.say(this.t.chooseLanguage, [[this.button("English", "lang:en"), this.button("বাংলা", "lang:bn")]]);
      case "cancel": return this.cancel();
      default: return this.say(this.t.confused);
    }
  }

  /** After a side question, repeat what we were in the middle of. */
  private async remind() { if (this.state.draft) await this.askNext(); }

  private async cancel() {
    const { step, draft } = this.state;
    if (step) {
      this.state.step = undefined;
      this.say(step.kind === "confirm" ? this.t.kept : this.t.cancelled);
      return this.remind();
    }
    if (!draft) return this.say(this.t.nothingToCancel);
    const worthKeeping = Object.keys(draft.fields).length > 0 || draft.images.length > 0;
    this.state.draft = undefined;
    this.state.discarded = worthKeeping ? draft : undefined;
    this.say(this.t.draftDiscarded(draft.fields.name ?? ""), worthKeeping ? [[this.button(this.t.btn.bringBack, `d:${draft.token}:restore`)]] : undefined);
  }

  /* ---------- Doing what was asked ---------- */

  private async obey(said: Command, text: string, aiCommand?: Command | null): Promise<void> {
    switch (said.intent) {
      case "add": return this.startAdd(said.fields);
      case "update": {
        const { fields, stockChange, addTo, removeFrom, photos } = said;
        return this.act("change", said.target, { fields, stockChange, addTo, removeFrom, photos, ...(photos ? { replace: REPLACE.test(text) } : {}) });
      }
      case "delete": return said.target || IT.test(text) ? this.act("delete", said.target) : this.pick("delete");
      case "open": case "publish": case "hide": return this.act(said.intent, said.target);
      case "list": await this.list(said.filter); return this.remind();
      case "stats": await this.stats(); return this.remind();
      case "categories": return this.categories();
      case "help": this.say(this.t.help); return this.remind();
      case "greeting": this.say(this.t.welcome, [[this.button(this.t.btn.add, "m:add"), this.button(this.t.btn.products, "m:products")]]); return this.remind();
      case "thanks": return this.say(this.t.thanks);
      case "no": return this.say(this.t.kept);
      case "undo": return this.state.undo ? this.undo(this.state.undo) : this.say(this.t.noUndo);
      case "cancel": return this.cancel();
      case "categoryAdd": return this.addCategory(said.name, said.parent);
      case "categoryRename": {
        const category = await this.findCategory(said.from);
        return category ? this.renameCategory(category.id, said.to) : this.say(this.t.noCategory(said.from));
      }
      case "categoryDelete": {
        const category = await this.findCategory(said.name);
        return category ? this.askCategoryDelete(category.id) : this.say(this.t.noCategory(said.name));
      }
      case "unknown": return this.guess(said, aiCommand);
      default: return this.say(this.t.confused);
    }
  }

  /** "Black hoodie stock 15" has no verb. What it means depends on whether that product exists. */
  private async guess(said: Extract<Command, { intent: "unknown" }>, aiCommand?: Command | null) {
    const { fields, text } = said, hasFields = Object.keys(fields).length > 0;
    if (text && text.split(/\s+/).length <= 12) {
      const { products, sure } = await this.match(text);
      const same = products.find((product) => sure && plainName(product.name) === plainName(text));
      if (same && hasFields) return this.change(same.id, { fields });
      if (sure && products.length && !hasFields) return products.length === 1 ? this.show(products[0]!) : this.choose("open", products, this.t.didYouMean);
      if (!aiCommand && hasFields) {
        const asNew = { name: tidyName(text), ...fields };
        return sure && products.length ? this.choose("change", products, this.t.existsOrNew(asNew.name), { fields }, asNew) : this.startAdd(asNew);
      }
    }
    if (aiCommand) {
      if (aiCommand.intent !== "update") return this.obey(aiCommand, text);
      // An outside service understood this, so show the change before making it.
      return this.act("change", aiCommand.target, { fields: aiCommand.fields }, true);
    }
    this.say(this.t.confused);
    await this.remind();
  }

  private async match(name: string) {
    const first = await catalog.matchProducts(this.db, name);
    if (first.sure) return first;
    const bare = withoutSuffix(name);
    const second = bare && bare !== name ? await catalog.matchProducts(this.db, bare) : first;
    return second.sure || !first.products.length ? second : first;
  }

  /** Finds the product a message means, then does the action or asks which one. */
  private async act(action: PickAction, target?: string, change?: Change, check = false): Promise<void> {
    if (!target) {
      const product = this.focus() ? await catalog.findProduct(this.db, this.focus()!) : null;
      return product ? this.perform(action, product, change, check) : this.pick(action, change);
    }
    const { products, sure } = await this.match(target);
    if (sure && products.length === 1) return this.perform(action, products[0]!, change, check);
    if (!products.length) { this.say(this.t.notFound(target)); return this.pick(action, change); }
    this.choose(action, products, sure ? this.t.didYouMean : `${this.t.notFound(target)} ${this.t.didYouMean}`, change);
  }

  private async perform(action: PickAction, product: Product, change?: Change, check = false): Promise<void> {
    this.focusOn(product.id);
    this.state.step = undefined;
    switch (action) {
      case "open": return this.show(product);
      case "edit": return this.editMenu(product);
      case "delete": return this.confirm({ action: "delete", id: product.id }, this.t.confirmDelete(product.name), this.t.btn.confirmDelete, product);
      case "publish":
        if (product.status === "published") return this.say(this.t.alreadyPublished(product.name));
        if (!product.category) { this.say(this.t.errors.category_required); return this.askField(product, "category"); }
        return this.confirm({ action: "publish", id: product.id }, this.t.confirmPublish(product.name), this.t.btn.confirmPublish, product);
      case "hide": {
        if (product.status !== "published") return this.say(`${this.t.same} ${this.t.labels.status}: ${this.t.statuses[product.status]}`);
        const { changeId } = await this.write(() => catalog.updateProduct(this.db, product.id, { status: "hidden" }, this.context.actor));
        return this.done(this.t.hiddenNow(product.name), product.id, changeId);
      }
      case "change": {
        const lines = check ? (Object.keys(change!.fields) as Field[]).map((field) => `${this.t.labels[field]}: ${esc(this.value(field, change!.fields))}`) : [];
        if (lines.length) return this.confirm({ action: "change", id: product.id, change: change! }, `${this.t.checkChange(product.name)}\n\n${lines.join("\n")}`, this.t.btn.confirmChange);
        return this.change(product.id, change!);
      }
    }
  }

  private confirm(what: { action: "delete" | "publish" | "categoryDelete"; id: number } | { action: "change"; id: number; change: Change; otherwise?: Change }, question: string, yes: string, product?: Product, no = this.t.btn.keep) {
    const token = newToken();
    this.state.step = { kind: "confirm", token, ...what };
    this.say(product ? `${question}\n\n${this.card(fieldsOf(product), product.id)}` : question,
      [[this.button(yes, `c:${token}:y`), this.button(no, `c:${token}:n`)]], product ? { photos: product.images.slice(0, 1) } : {});
  }

  private async confirmed(yes: boolean) {
    const step = this.state.step;
    if (step?.kind !== "confirm") return;
    this.state.step = undefined;
    if (!yes) {
      if (step.action === "change" && step.otherwise) return this.change(step.id, step.otherwise, true);
      this.say(this.t.kept);
      return this.remind();
    }
    switch (step.action) {
      case "change": return this.change(step.id, step.change, true);
      case "categoryDelete": {
        const category = await catalog.getCategory(this.db, step.id);
        await this.write(() => catalog.deleteCategory(this.db, step.id));
        return this.say(this.t.categoryDeleted(category.name));
      }
      case "delete": {
        const { before, changeId } = await this.write(() => catalog.deleteProduct(this.db, step.id, this.context.actor));
        this.state.focus = undefined;
        this.state.undo = changeId;
        this.say(this.t.deleted(before.name), [[this.button(this.t.btn.undo, `u:${changeId}`)]]);
        return this.remind();
      }
      case "publish": {
        const { after, changeId } = await this.write(() => catalog.updateProduct(this.db, step.id, { status: "published" }, this.context.actor));
        return this.done(this.t.published(after.name), after.id, changeId);
      }
    }
  }

  /** Reports a finished change, with the way back. */
  private async done(text: string, id: number, changeId: number) {
    this.focusOn(id);
    this.state.undo = changeId;
    this.say(text, [[this.button(this.t.btn.undo, `u:${changeId}`), this.button(this.t.btn.view, `p:${id}:open`), this.button(this.t.btn.edit, `p:${id}:edit`)]]);
    if (this.state.draft?.asking) await this.askNext();
  }

  private async undo(changeId: number) {
    this.state.undo = undefined;
    const { product } = await this.write(() => catalog.undoChange(this.db, changeId, this.context.actor));
    if (product) this.focusOn(product.id); else this.state.focus = undefined;
    this.say(product ? `${this.t.undone} <b>${esc(product.name)}</b>` : this.t.undone, product ? [[this.button(this.t.btn.view, `p:${product.id}:open`)]] : undefined);
  }

  /* ---------- Changing an existing product ---------- */

  private async change(id: number, wanted: Change, categoryChecked = false): Promise<void> {
    await this.db.query("select 1 from products where id = $1 for update", [id]);
    const product = await catalog.getProduct(this.db, id);
    this.focusOn(id);
    this.state.step = undefined;
    if (wanted.images?.length) return this.savePhotos(product, wanted.images, wanted.replace ?? false);
    if (wanted.photos) return wanted.replace && product.images.length ? this.askPhotos(product, true) : product.images.length ? this.photoMenu(product) : this.askPhotos(product, false);

    const next: Fields = { ...wanted.fields };
    if (wanted.stockChange !== undefined) {
      if (product.stock === null) return this.say(this.t.noStockYet);
      if (product.stock + wanted.stockChange < 0) return this.say(this.t.notEnough(product.stock));
      next.stock = product.stock + wanted.stockChange;
    }
    const has = (list: string[], item: string) => list.some((other) => other.toLowerCase() === item.toLowerCase());
    for (const field of wanted.addTo ?? []) next[field] = [...product[field], ...(next[field] ?? []).filter((item) => !has(product[field], item))];
    for (const field of wanted.removeFrom ?? []) next[field] = product[field].filter((item) => !has(next[field] ?? [], item));
    const { fields, bad } = validate(next);
    if (bad) { this.say(this.t.askAgain[bad as EditField]); this.state.step = { kind: "field", productId: id, field: bad as EditField }; return; }
    if (!Object.keys(fields).length) return this.editMenu(product);

    if (fields.category && !categoryChecked) {
      const known = (await this.categoryNames()).find((name) => name.toLowerCase() === fields.category!.toLowerCase());
      if (known) fields.category = known;
      else {
        const like = await catalog.similarCategory(this.db, fields.category);
        if (like) return this.confirm({ action: "change", id, change: { fields: { ...fields, category: like.name } }, otherwise: { fields } }, this.t.isItCategory(fields.category, like.name), this.t.btn.useCategory(like.name), undefined, this.t.btn.newCategory(fields.category));
      }
    }
    const old = fieldsOf(product);
    if (!(Object.keys(fields) as Field[]).some((field) => differs(fields[field], old[field]))) return this.say(`${this.t.same} <b>${esc(product.name)}</b>`, [[this.button(this.t.btn.view, `p:${id}:open`), this.button(this.t.btn.edit, `p:${id}:edit`)]]);

    const { after, changeId } = await this.write(() => catalog.updateProduct(this.db, id, fields, this.context.actor));
    const now = fieldsOf(after), lines: string[] = [];
    for (const field of EDITABLE) {
      if (field === "images" || !differs(old[field], now[field])) continue;
      lines.push(field === "description" ? `${this.t.labels.description}: ${esc(short(this.value(field, now), 200))}` : `${this.t.labels[field]}: ${esc(this.value(field, old))} → ${esc(this.value(field, now))}`);
    }
    const note = old.previousPrice && !now.previousPrice && fields.previousPrice === undefined ? `\n\n${this.t.previousCleared}` : "";
    await this.done(`${this.t.changed(after.name)}\n\n${lines.join("\n")}${note}`, id, changeId);
  }

  private editMenu(product: Product) {
    this.focusOn(product.id);
    this.say(this.t.editWhat(product.name), [...chunk(EDITABLE.map((field) => this.button(this.t.labels[field], `p:${product.id}:f.${field}`)), 3), [this.button(this.t.btn.delete, `p:${product.id}:del`), this.button(this.t.btn.view, `p:${product.id}:open`)]]);
  }

  private async askField(product: Product, field: EditField) {
    if (field === "images") return product.images.length ? this.photoMenu(product) : this.askPhotos(product, false);
    this.focusOn(product.id);
    this.state.step = { kind: "field", productId: product.id, field };
    const current = fieldsOf(product), rows = await this.choices(field, (value) => `p:${product.id}:v.${field}.${value}`, product.category?.id);
    if (!REQUIRED.includes(field) && !YES_NO.includes(field) && !empty(current[field])) rows.push([this.button(this.t.btn.clear, `p:${product.id}:v.${field}.clear`)]);
    this.say(`${this.t.ask[field]}${YES_NO.includes(field) ? "" : `\n${this.t.labels[field]}: ${esc(short(this.value(field, current), 300))}`}`, [...rows, [this.button(this.t.btn.cancel, "m:cancel")]]);
  }

  /** Ready-made answers: yes or no, or the categories that already exist. */
  private async choices(field: EditField, data: (value: string) => string, categoryId?: number): Promise<Button[][]> {
    if (YES_NO.includes(field)) return [[this.button(this.t.yes, data("yes")), this.button(this.t.no, data("no"))]];
    if (field !== "category" && field !== "subcategory") return [];
    const all = (await catalog.listCategories(this.db)).filter((item) => (field === "category" ? item.parentId === null : item.parentId === categoryId && categoryId !== undefined));
    return chunk(all.sort((a, b) => b.products - a.products).slice(0, 12).map((item) => this.button(item.name, data(String(item.id)))), 3);
  }
  private async choiceValue(field: EditField, value: string): Promise<Fields> {
    if (value === "clear") return { [field]: field === "description" ? "" : field === "sizes" || field === "colors" ? [] : null };
    if (YES_NO.includes(field)) return { [field]: value === "yes" };
    return { [field]: (await catalog.getCategory(this.db, Number(value))).name };
  }

  /* ---------- Steps: a question about something that already exists ---------- */

  /** False means the message was about something else, and the step is over. */
  private async answerStep(text: string, said: Understood): Promise<boolean> {
    const step = this.state.step!, isPlain = said.intent === "unknown";
    const leave = () => { this.state.step = undefined; return false; };
    if (said.intent === "cancel") { await this.cancel(); return true; }
    switch (step.kind) {
      case "confirm": {
        const again = said.intent === step.action && !("target" in said && said.target); // "Publish it" when asked "Publish?"
        const no = said.intent === "no" || said.intent === "skip";
        if (said.intent !== "yes" && !no && !again) return leave(); // They moved on, so nothing is deleted or published.
        await this.confirmed(!no);
        return true;
      }
      case "search": leave(); await this.list(said.intent === "list" ? said.filter : { q: text.trim() }); return true;
      case "category":
        leave();
        if (said.intent.startsWith("category") || said.intent === "categories") return false;
        await (step.action === "rename" ? this.renameCategory(step.id!, text.trim()) : this.addCategory(text.trim(), step.id));
        return true;
      case "field": {
        if (said.intent === "undo") return leave();
        if (said.intent === "skip" || said.intent === "back") { leave(); this.say(this.t.kept); return true; }
        const isText = step.field === "name" || step.field === "description";
        if (!isText && !isPlain && !(said.intent === "update" && !said.target) && !["yes", "no"].includes(said.intent)) return leave();
        const about = "fields" in said ? Object.keys(said.fields) : [];
        const fields = this.isAboutOther(step.field, said) ? null : readAnswer(step.field, text, await this.categoryNames());
        if (!fields && about.length) return leave(); // "Black hoodie price 900": another detail, or another product.
        if (fields) await this.change(step.productId, { fields }); else this.say(this.t.askAgain[step.field]);
        return true;
      }
      case "photo":
        leave();
        if (said.intent !== "skip" && said.intent !== "thanks" && !rx("^(?:done|finished|that's all|শেষ|shesh|hoise)[.!]*$").test(normalize(text))) return false;
        this.say(this.t.gotIt);
        return true;
      case "pick": {
        if (said.intent === "no") { await this.cancel(); return true; }
        if (!isPlain && said.intent !== "yes") return leave();
        const { products, sure } = await this.match(text.trim());
        if (products.length) await (sure && products.length === 1 ? this.perform(step.action, products[0]!, step.change) : this.choose(step.action, products, this.t.didYouMean, step.change));
        else if (isPlain && Object.keys(said.fields).length) return leave();
        else this.say(`${this.t.notFound(text.trim())} ${this.t.whichProduct}`, [[this.button(this.t.btn.products, "m:products"), this.button(this.t.btn.cancel, "m:cancel")]]);
        return true;
      }
      case "loose": {
        leave();
        if (!isPlain && said.intent !== "add") return false;
        const { products, sure } = isPlain ? await this.match(text.trim()) : { products: [], sure: false };
        if (sure && products.length === 1) await this.change(products[0]!.id, { fields: {}, images: step.images });
        else await this.startAdd(said.intent === "add" ? said.fields : readAnswer("name", text, await this.categoryNames()) ?? {}, step.images);
        return true;
      }
    }
  }

  private async pick(action: PickAction, change?: Change) {
    const { products } = await catalog.listProducts(this.db, {}, 1, PAGE);
    if (!products.length) return this.say(this.t.noProducts, [[this.button(this.t.btn.add, "m:add")]]);
    const question = action === "delete" ? this.t.whichDelete : action === "edit" || action === "change" ? this.t.whichEdit : this.t.whichProduct;
    this.choose(action, products, `${question} ${this.t.orType}`, change);
  }

  private choose(action: PickAction, products: Product[], question: string, change?: Change, asNew?: Fields) {
    const token = newToken();
    this.state.step = { kind: "pick", token, action, ...(change ? { change } : {}), ...(asNew ? { asNew } : {}) };
    const rows = products.slice(0, PAGE).map((product) => [this.button(`${short(product.name, 26)} · ${this.money(product.price)}`, `k:${token}:${product.id}`)]);
    if (asNew) rows.push([this.button(this.t.btn.asNew, `k:${token}:new`)]);
    this.say(question, [...rows, [this.button(this.t.btn.cancel, "m:cancel")]]);
  }

  /* ---------- Adding a product ---------- */

  private async startAdd(fields: Fields, images: string[] = []) {
    this.state.step = undefined;
    const old = this.state.draft, more = Object.keys(fields).length > 0 || images.length > 0;
    if (old && (Object.keys(old.fields).length || old.images.length)) {
      if (more && old.fields.name && (!fields.name || plainName(fields.name) === plainName(old.fields.name))) return this.merge(fields, images);
      this.state.discarded = newDraft(fields, images); // Kept aside in case they choose to start over.
      return this.say(this.t.unfinished(old.fields.name ?? ""), [[this.button(this.t.btn.continue, `d:${old.token}:continue`), this.button(this.t.btn.startOver, `d:${old.token}:over`)]]);
    }
    this.state.draft = newDraft({}, images);
    this.state.discarded = undefined;
    return Object.keys(fields).length ? this.merge(fields, [], this.t.letsAdd) : this.askNext(this.t.letsAdd);
  }

  /** Adds details to the draft, checks them, and moves on. */
  private async merge(input: Fields, images: string[] = [], intro?: string): Promise<void> {
    const draft = this.state.draft!, asked = draft.asking, notes: string[] = [];
    const { fields, bad } = validate(input);
    if (fields.name) {
      const name = fields.name;
      try { await catalog.checkName(this.db, name); } catch (error) {
        if (!(error instanceof CatalogError)) throw error;
        delete fields.name;
        this.store(draft, fields, images);
        draft.asking = "name";
        return this.say(this.t.duplicate(name), [[this.button(this.t.btn.openIt, `p:${error.productId}:open`), this.button(this.t.btn.cancel, `d:${draft.token}:cancel`)]]);
      }
    }
    const category = fields.category;
    if (category) {
      const known = (await this.categoryNames()).find((name) => name.toLowerCase() === category.toLowerCase());
      const like = known ? null : await catalog.similarCategory(this.db, category);
      if (known) fields.category = known;
      if (like) {
        delete fields.category;
        this.store(draft, fields, images);
        draft.asking = "category";
        draft.guess = { typed: category, like: like.name };
        return this.say(this.t.isItCategory(category, like.name), [[this.button(this.t.btn.useCategory(like.name), `d:${draft.token}:like`), this.button(this.t.btn.newCategory(category), `d:${draft.token}:typed`)]]);
      }
      if (!known) notes.push(this.t.willCreateCategory(category));
      if (draft.fields.category !== fields.category && fields.subcategory === undefined) delete draft.fields.subcategory;
    }
    this.store(draft, fields, images);
    const { price, previousPrice } = draft.fields;
    if (price && previousPrice && previousPrice <= price) { delete draft.fields.previousPrice; notes.push(this.t.previousTooLow); }
    if (bad) { draft.asking = bad as EditField; return this.say([...notes, this.t.askAgain[bad as EditField]].join("\n")); }

    const heard = (Object.keys(fields) as EditField[]).filter((field) => field !== asked && draft.fields[field as Field] !== undefined)
      .map((field) => `${this.t.labels[field]}: ${esc(short(this.value(field, draft.fields), 80))}`);
    if (asked && (asked === "images" ? images.length > 0 : fields[asked as Field] !== undefined)) {
      if (!draft.returning) draft.history.push(asked);
      draft.asking = undefined;
      draft.returning = false;
    }
    // A detail that answers a different question: repeat it back, then ask the open question again.
    // The preview shows everything anyway.
    const isPreview = !draft.asking && !this.missing(draft);
    await this.askNext([intro, isPreview ? "" : heard.join("\n"), ...notes].filter(Boolean).join("\n\n") || undefined);
  }

  private store(draft: Draft, fields: Fields, images: string[]) {
    Object.assign(draft.fields, fields);
    draft.images = [...new Set([...draft.images, ...images])].slice(0, MAX_IMAGES);
    draft.guess = undefined;
  }

  private missing(draft: Draft) {
    return FLOW.find((field) => (field === "images" ? !draft.images.length : draft.fields[field as Field] === undefined) && !draft.skipped.includes(field));
  }

  private async askNext(intro?: string): Promise<void> {
    const draft = this.state.draft!, token = draft.token, missing = this.missing(draft);
    if (!missing && !draft.asking) return this.preview(intro);
    const field = (draft.asking ??= missing!);
    const parent = field === "subcategory" ? (await this.findCategory(draft.fields.category ?? ""))?.id : undefined;
    const rows = await this.choices(field, (value) => `d:${token}:v.${field}.${value}`, parent), last: Button[] = [];
    if (draft.returning) {
      if (field === "images") rows.push(...chunk(draft.images.map((_, i) => this.button(this.t.btn.removePhoto(i + 1), `d:${token}:x.${i}`)), 2));
      else if (!REQUIRED.includes(field) && !YES_NO.includes(field) && !empty(draft.fields[field as Field])) last.push(this.button(this.t.btn.clear, `d:${token}:v.${field}.clear`));
      last.push(this.button(this.t.btn.preview, `d:${token}:preview`));
    } else {
      if (draft.history.length) last.push(this.button(this.t.btn.back, `d:${token}:back.${field}`));
      if (!REQUIRED.includes(field)) last.push(this.button(this.t.btn.skip, `d:${token}:skip.${field}`));
    }
    this.say(`${intro ? `${intro}${intro === this.t.letsAdd ? " " : "\n\n"}` : ""}${this.t.ask[field]}`, [...rows, last]);
  }

  private async preview(intro?: string) {
    const draft = this.state.draft!, token = draft.token;
    draft.returning = false;
    const blank = EDITABLE.filter((field) => (field === "images" ? !draft.images.length : !YES_NO.includes(field) && empty(draft.fields[field as Field])));
    const notSet = blank.length ? `\n\n${this.t.notSet(blank.map((field) => this.t.labels[field]).join(", "))}` : "";
    const hint = EXTRA.some((field) => blank.includes(field)) ? `\n${this.t.previewHint}` : "";
    this.say(`${intro ? `${intro}\n\n` : ""}${this.t.previewTitle}\n\n${this.card(draft.fields)}${notSet}${hint}`, [[
      this.button(this.t.btn.publish, `d:${token}:publish`), this.button(this.t.btn.edit, `d:${token}:edit`), this.button(this.t.btn.cancel, `d:${token}:cancel`),
    ]], { photos: await catalog.findImages(this.db, draft.images) });
  }

  private async save(status: Status) {
    const draft = this.state.draft!, { name, price, category } = draft.fields;
    if (!name || !price || (status === "published" && !category)) { draft.asking = !name ? "name" : !price ? "price" : "category"; return this.askNext(); }
    try {
      const { product, changeId } = await this.write(() => catalog.createProduct(this.db, { ...draft.fields, name, price, status }, draft.images, this.context.actor));
      this.state.draft = this.state.discarded = undefined;
      this.focusOn(product.id);
      this.state.undo = changeId;
      const live = status === "published";
      this.say(`${live ? this.t.published(product.name) : this.t.savedAsDraft(product.name)} #${product.id}`, [
        [live ? this.button(this.t.btn.another, "m:add") : this.button(this.t.btn.publish, `p:${product.id}:pub`), this.button(this.t.btn.view, `p:${product.id}:open`)], [this.button(this.t.btn.undo, `u:${changeId}`)],
      ]);
    } catch (error) {
      if (!(error instanceof CatalogError) || error.code !== "duplicate_name") throw error;
      draft.asking = "name"; // Someone else saved this name in the meantime.
      this.say(this.t.duplicate(name));
    }
  }

  private async skip() {
    const draft = this.state.draft!, field = draft.asking;
    if (field && !draft.returning) {
      if (REQUIRED.includes(field)) return this.askNext(this.t.required(this.t.labels[field]));
      draft.skipped.push(field);
      draft.history.push(field);
    }
    draft.asking = undefined;
    return this.askNext();
  }

  private async back() {
    const draft = this.state.draft!, previous = draft.returning ? undefined : draft.history.pop();
    if (previous) {
      draft.skipped = draft.skipped.filter((field) => field !== previous);
      if (previous !== "images") delete draft.fields[previous as Field];
      draft.asking = previous;
    } else if (draft.returning) draft.asking = undefined;
    return this.askNext();
  }

  /** A message while a product is being added. False means it was about something else. */
  private async answerDraft(text: string, said: Understood): Promise<boolean> {
    const draft = this.state.draft!, field = draft.asking, isText = field === "name" || field === "description";
    const own = !("target" in said && said.target) || plainName(said.target) === plainName(draft.fields.name ?? ""); // About this product, as far as the wording goes.
    switch (said.intent) {
      case "cancel": await this.cancel(); return true;
      case "skip": await this.skip(); return true;
      case "back": await this.back(); return true;
      case "saveDraft": await this.save("draft"); return true;
      case "yes": case "no":
        if (draft.guess) { await this.takeGuess(said.intent === "yes"); return true; }
        if (!field) { await (said.intent === "yes" ? this.save("published") : this.draftMenu()); return true; }
        break;
      case "publish":
        if (field === "name" && said.target) break;
        if (!own) return false;
        // Only after the preview, so the person has seen what goes live.
        await (field || this.missing(draft) ? this.askNext() : this.save("published"));
        return true;
      case "stats": case "categories": case "help": case "undo": return false;
      case "categoryAdd": case "categoryRename": case "categoryDelete": if (!isText) return false; break;
      case "list": if (!isText || (text.length < 60 && LOOK_UP.test(normalize(text)))) return false; break;
      case "greeting": case "thanks": if (!isText) { await this.askNext(); return true; } break;
      case "hide": case "open": if (!isText) return false; break;
      case "delete": if (isText && said.target) break; if (!own) return false; await this.cancel(); return true;
      case "add": if (!isText && said.fields.name && field) return false; if (!field) return false; break;
      case "update": {
        if (field === "name") break;
        // "Change the price to 950" means this product. "Change the price of the wallet to 950" means another one.
        if (!own) {
          const { products, sure } = await this.match(said.target!);
          if (sure && products.length) return false;
          if (field === "description") break;
        }
        if (field === "description" && text.length > 80) break;
        if (said.photos) {
          draft.asking = "images";
          draft.returning = draft.images.length > 0;
          if (REPLACE.test(text)) draft.images = [];
          await this.askNext();
          return true;
        }
        const named = this.adjust(draft, said);
        const fields = Object.keys(named).length || !field || field === "description" ? named : readAnswer(field, text, await this.categoryNames()) ?? {};
        if (Object.keys(fields).length) await this.merge(fields); else if (field) this.say(this.t.askAgain[field]); else this.draftMenu();
        return true;
      }
    }
    const extra = said.intent === "unknown" && Object.keys(said.fields).length ? said.fields : null;
    const answer = field && !this.isAboutOther(field, said) ? readAnswer(field, text, await this.categoryNames()) : null;
    if (answer ?? extra) await this.merge((answer ?? extra)!);
    else if (field) this.say(this.t.askAgain[field], REQUIRED.includes(field) ? undefined : [[this.button(this.t.btn.skip, `d:${draft.token}:skip.${field}`)]]);
    else return false;
    return true;
  }

  /** "Price 900" is not a category or a size, even while one of those is being asked for. */
  private isAboutOther(field: EditField, said: Understood) {
    const named = "fields" in said ? Object.keys(said.fields) : [];
    return FREE_TEXT.includes(field) && named.length > 0 && !named.includes(field) && !(said.intent === "unknown" && said.text);
  }

  private adjust(draft: Draft, said: Extract<Command, { intent: "update" }>): Fields {
    const fields = { ...said.fields };
    for (const field of said.addTo ?? []) fields[field] = [...(draft.fields[field] ?? []), ...(fields[field] ?? [])];
    for (const field of said.removeFrom ?? []) fields[field] = (draft.fields[field] ?? []).filter((item) => !fields[field]!.some((gone) => gone.toLowerCase() === item.toLowerCase()));
    if (said.stockChange !== undefined) fields.stock = Math.max(0, (draft.fields.stock ?? 0) + said.stockChange);
    return fields;
  }

  private async takeGuess(like: boolean) {
    const draft = this.state.draft!, guess = draft.guess;
    if (!guess) return this.askNext();
    this.store(draft, { category: like ? guess.like : guess.typed }, []);
    if (!draft.returning) draft.history.push("category");
    draft.asking = undefined;
    draft.returning = false;
    await this.askNext(like ? undefined : this.t.willCreateCategory(guess.typed));
  }

  private draftMenu() {
    const { token, fields } = this.state.draft!;
    this.say(this.t.editWhat(fields.name ?? ""), [...chunk(EDITABLE.map((field) => this.button(this.t.labels[field], `d:${token}:f.${field}`)), 3), [this.button(this.t.btn.preview, `d:${token}:preview`)]]);
  }

  /* ---------- Photos ---------- */

  private askPhotos(product: Product, replace: boolean) {
    this.focusOn(product.id);
    this.state.step = { kind: "photo", productId: product.id, replace };
    this.say(replace ? this.t.photoReplace : this.t.photoSend, [[this.button(this.t.btn.cancel, "m:cancel")]]);
  }

  private photoMenu(product: Product) {
    this.say(`<b>${esc(product.name)}</b>\n${this.t.labels.images}: ${product.images.length}`, [
      [this.button(this.t.btn.addPhotos, `p:${product.id}:addimg`), this.button(this.t.btn.replacePhotos, `p:${product.id}:repimg`)],
      ...chunk(product.images.map((image, i) => this.button(this.t.btn.removePhoto(i + 1), `x:${image.id}`)), 2),
    ], { photos: product.images });
  }

  private async savePhotos(product: Product, images: string[], replace: boolean) {
    const { after, changeId } = await this.write(() => catalog.addImages(this.db, product.id, images, this.context.actor, replace));
    this.state.step = { kind: "photo", productId: product.id, replace: false }; // More photos may follow.
    await this.done(`<b>${esc(product.name)}</b>\n${this.t.photoSaved(after.images.length)}`, product.id, changeId);
  }

  private async onPhotos(input: Extract<Input, { type: "photos" }>) {
    if (input.problem) { this.say(this.t.photoProblem[input.problem]); if (!input.images.length) return; }
    const caption = input.caption?.trim(), names = await this.categoryNames();
    const said = caption ? understand(caption, names) : null;
    if (said) this.hear(said);
    const { step, draft } = this.state, ids = input.images.map((image) => image.id);

    if (said?.intent === "update" && (said.target || (!draft && this.focus()))) return this.act("change", said.target, { fields: {}, images: ids, replace: REPLACE.test(caption!) });
    if (!draft && said?.intent === "add") return this.startAdd(said.fields, ids);
    if (!draft && said?.intent === "unknown" && step?.kind !== "photo") {
      const { products, sure } = Object.keys(said.fields).length ? { products: [], sure: false } : await this.match(caption!);
      return sure && products.length ? this.act("change", caption!, { fields: {}, images: ids }) : this.startAdd(readAnswer("name", caption!, names) ?? {}, ids);
    }
    if (step?.kind === "photo") {
      const product = await catalog.getProduct(this.db, step.productId);
      const fresh = step.replace ? ids : await this.unseen(product.images.map((image) => image.id), input.images);
      return fresh.length ? this.savePhotos(product, fresh, step.replace) : this.say(this.t.photoSame);
    }
    if (draft) {
      this.state.step = undefined;
      const fresh = await this.unseen(draft.images, input.images), total = draft.images.length + fresh.length;
      if (!fresh.length) return this.say(this.t.photoSame);
      if (total > MAX_IMAGES) this.say(this.t.photoTooMany(MAX_IMAGES));
      const fields = said && (said.intent === "unknown" || said.intent === "update" || said.intent === "add") ? said.fields : {};
      return this.merge(fields, fresh, `${this.t.photoSaved(Math.min(MAX_IMAGES, total))}${draft.images.length ? "" : ` ${this.t.photoTip}`}`);
    }
    const focus = this.focus() ? await catalog.findProduct(this.db, this.focus()!) : null, token = newToken();
    // The rest of an album can arrive on its own, so earlier photos are kept.
    this.state.step = { kind: "loose", token, images: [...(step?.kind === "loose" ? step.images : []), ...ids].slice(0, MAX_IMAGES), ...(focus ? { productId: focus.id } : {}) };
    this.say(this.t.photoWhere, [focus ? [this.button(this.t.btn.addTo(short(focus.name, 28)), `o:${token}:focus`)] : [], [this.button(this.t.btn.newProduct, `o:${token}:new`), this.button(this.t.btn.cancel, "m:cancel")]]);
  }

  /** Leaves out photos that are already there. */
  private async unseen(existing: string[], incoming: { id: string; sha256: string }[]) {
    const known = new Set((await this.db.query<{ sha256: string }>("select sha256 from product_images where id = any($1::uuid[])", [existing])).rows.map((row) => row.sha256));
    return incoming.filter((image) => !known.has(image.sha256) && known.add(image.sha256)).map((image) => image.id);
  }

  /* ---------- Looking things up ---------- */

  private show(product: Product) {
    this.focusOn(product.id);
    this.state.step = undefined;
    const id = product.id;
    this.say(this.card(fieldsOf(product), id), [
      [this.button(this.t.btn.edit, `p:${id}:edit`), this.button(this.t.btn.delete, `p:${id}:del`), product.status === "published" ? this.button(this.t.btn.hide, `p:${id}:hide`) : this.button(this.t.btn.publish, `p:${id}:pub`)],
    ], { photos: product.images });
  }

  private async list(filter: catalog.Filter, page = 1, turning?: string) {
    const { products, total } = await catalog.listProducts(this.db, filter, page, PAGE);
    this.state.step = undefined;
    const { filters: f, btn: b } = this.t, isAll = Object.values(filter).every((value) => value === undefined);
    if (!total) return this.say(isAll ? this.t.noProducts : this.t.noMatches, [[this.button(b.add, "m:add"), ...(isAll ? [] : [this.button(b.products, "m:products")])]]);
    if (total === 1 && filter.q) return this.show(products[0]!);
    const token = turning ?? newToken(), pages = Math.ceil(total / PAGE), first = (page - 1) * PAGE + 1;
    this.state.list = { token, filter };
    const about = [filter.q && `“${filter.q}”`, filter.category, filter.subcategory, filter.status && this.t.statuses[filter.status], filter.featured && f.featured, filter.newArrival && f.newArrival, filter.stock && f[filter.stock],
      filter.minPrice !== undefined && f.over(this.money(filter.minPrice)), filter.maxPrice !== undefined && f.under(this.money(filter.maxPrice))].filter(Boolean);
    const lines = products.map((product, i) => {
      const details = [this.money(product.price), product.stock !== null && this.t.stock(product.stock), product.status !== "published" && this.t.statuses[product.status]].filter(Boolean);
      return `${first + i}. <b>${esc(product.name)}</b>\n    ${details.join(" · ")}`;
    });
    this.say(`${this.t.list(total)}${about.length ? `\n${esc(about.join(" · "))}` : ""}\n\n${lines.join("\n")}\n\n${this.t.tapNumber}${pages > 1 ? ` ${this.t.page(page, pages)}` : ""}`, [
      ...chunk(products.map((product, i) => this.button(String(first + i), `p:${product.id}:open`)), 4),
      [...(page > 1 ? [this.button(b.previous, `l:${token}:${page - 1}`)] : []), ...(page < pages ? [this.button(b.next, `l:${token}:${page + 1}`)] : [])],
    ], { edit: turning !== undefined });
  }

  private async stats() {
    const stats = await catalog.getStats(this.db), labels = this.t.statLines;
    const lines = (Object.keys(labels) as (keyof typeof labels)[]).map((key) => `${labels[key]}: <b>${key === "stockValue" ? this.money(stats[key]) : stats[key].toLocaleString("en-US")}</b>`);
    const top = (await catalog.listCategories(this.db)).filter((item) => item.parentId === null && item.products).sort((a, b) => b.products - a.products).slice(0, 8);
    this.say(`${this.t.stats}\n\n${lines.join("\n")}${top.length ? `\n\n${this.t.categories}\n${top.map((item) => `${esc(item.name)}: ${item.products}`).join("\n")}` : ""}`);
  }

  /* ---------- Categories ---------- */

  private async categories() {
    this.state.step = undefined;
    const all = await catalog.listCategories(this.db), tops = all.filter((item) => item.parentId === null);
    if (!all.length) return this.say(this.t.noCategories, [[this.button(this.t.btn.addCategory, "g:add")]]);
    let text = `${this.t.categories}\n`;
    for (const top of tops) for (const [item, indent] of [[top, ""], ...all.filter((child) => child.parentId === top.id).map((child) => [child, "    "])] as [catalog.Category, string][]) {
      if (text.length < 3700) text += `\n${indent}${indent ? esc(item.name) : `<b>${esc(item.name)}</b>`} · ${this.t.count(item.products)}`;
    }
    this.say(text, [...chunk(tops.slice(0, 60).map((item) => this.button(item.name, `g:${item.id}:open`)), 3), [this.button(this.t.btn.addCategory, "g:add")]]);
  }

  private async category(category: catalog.Category) {
    const { id } = category, children = (await catalog.listCategories(this.db)).filter((item) => item.parentId === id);
    this.say(`<b>${esc(category.name)}</b> · ${this.t.count(category.products)}`, [
      ...chunk(children.slice(0, 30).map((item) => this.button(item.name, `g:${item.id}:open`)), 3),
      [...(category.products ? [this.button(this.t.btn.showProducts, `g:${id}:list`)] : []), this.button(this.t.btn.rename, `g:${id}:rename`), this.button(this.t.btn.delete, `g:${id}:delete`)],
      category.parentId === null ? [this.button(this.t.btn.addSubcategory, `g:${id}:sub`)] : [],
    ]);
  }

  private async findCategory(name: string) {
    const wanted = name.trim().toLowerCase();
    return (await catalog.listCategories(this.db)).find((item) => item.name.toLowerCase() === wanted); // Main categories come first.
  }

  private async addCategory(name: string, parent?: string | number) {
    const { fields } = validate({ category: tidyName(name) });
    if (!fields.category) return this.say(this.t.askAgain.category);
    const above = typeof parent === "string" ? await this.findCategory(parent) : undefined;
    if (typeof parent === "string" && !above) return this.say(this.t.noCategory(parent));
    await this.write(() => catalog.addCategory(this.db, fields.category!, typeof parent === "number" ? parent : above ? above.parentId ?? above.id : null));
    this.say(this.t.categoryAdded(fields.category));
    await this.remind();
  }

  private async renameCategory(id: number, name: string) {
    const { fields } = validate({ category: tidyName(name) }), old = await catalog.getCategory(this.db, id);
    if (!fields.category) return this.say(this.t.askAgain.category);
    await this.write(() => catalog.renameCategory(this.db, id, fields.category!));
    if (this.state.draft?.fields.category === old.name) this.state.draft.fields.category = fields.category;
    this.say(this.t.categoryRenamed(fields.category));
    await this.remind();
  }

  private async askCategoryDelete(id: number) {
    const category = await catalog.getCategory(this.db, id);
    if (category.products || (await catalog.listCategories(this.db)).some((item) => item.parentId === id)) return this.say(this.t.errors.category_in_use, [category.products ? [this.button(this.t.btn.showProducts, `g:${id}:list`)] : []]);
    this.confirm({ action: "categoryDelete", id }, this.t.confirmCategoryDelete(category.name), this.t.btn.confirmDelete);
  }

  /* ---------- Buttons ---------- */

  private stale() { this.toast = this.t.stale; this.clearButtons = true; }

  private async onButton(data: string) {
    const [kind, key = "", action = ""] = data.split(":"), { step } = this.state;
    switch (kind) {
      case "lang":
        this.state.language = key === "bn" ? "bn" : "en";
        this.t = TEXTS[this.state.language];
        this.clearButtons = true;
        this.say(this.t.languageSet);
        return this.remind();
      case "m":
        if (key === "add") return this.startAdd({});
        if (key === "products") return this.list({});
        this.clearButtons = true;
        return step ? this.cancel() : undefined;
      case "u": this.clearButtons = true; return this.undo(Number(key));
      case "l": return this.state.list?.token === key ? this.list(this.state.list.filter, Number(action), key) : this.stale();
      case "x": {
        const row = (await this.db.query<{ product_id: number }>("select product_id from product_images where id::text = $1 and deleted_at is null and product_id is not null", [key])).rows[0];
        if (!row) return this.stale();
        this.clearButtons = true;
        const { after, changeId } = await this.write(() => catalog.removeImage(this.db, row.product_id, key, this.context.actor));
        return this.done(`${this.t.photoRemoved} <b>${esc(after.name)}</b>`, after.id, changeId);
      }
      case "c":
        if (step?.kind !== "confirm" || step.token !== key) return this.stale();
        this.clearButtons = true;
        return this.confirmed(action === "y");
      case "k":
        if (step?.kind !== "pick" || step.token !== key) return this.stale();
        this.clearButtons = true;
        return action === "new" ? this.startAdd(step.asNew ?? {}, step.change?.images) : this.perform(step.action, await catalog.getProduct(this.db, Number(action)), step.change);
      case "o":
        if (step?.kind !== "loose" || step.token !== key) return this.stale();
        this.clearButtons = true;
        return action === "new" || !step.productId ? this.startAdd({}, step.images) : this.change(step.productId, { fields: {}, images: step.images });
      case "g": return this.categoryButton(key, action);
      case "p": return this.productButton(Number(key), action);
      case "d": return this.draftButton(key, action);
      default: return this.stale();
    }
  }

  private async categoryButton(key: string, action: string) {
    if (key === "add") { this.state.step = { kind: "category", action: "add" }; return this.say(this.t.categoryName); }
    const id = Number(key), category = await catalog.getCategory(this.db, id);
    switch (action) {
      case "list": return this.list(category.parentId === null ? { category: category.name } : { category: (await catalog.getCategory(this.db, category.parentId)).name, subcategory: category.name });
      case "rename": this.state.step = { kind: "category", action: "rename", id }; return this.say(this.t.categoryRename(category.name));
      case "sub": this.state.step = { kind: "category", action: "add", id }; return this.say(this.t.subcategoryName(category.name));
      case "delete": return this.askCategoryDelete(id);
      default: return this.category(category);
    }
  }

  private async productButton(id: number, action: string) {
    const product = await catalog.getProduct(this.db, id);
    if (action.startsWith("f.")) return this.askField(product, action.slice(2) as EditField);
    if (action.startsWith("v.")) {
      const [, field, value] = action.split(".") as [string, EditField, string];
      this.clearButtons = true;
      return this.change(id, { fields: await this.choiceValue(field, value) }, true);
    }
    switch (action) {
      case "edit": this.state.step = undefined; return this.editMenu(product);
      case "del": return this.perform("delete", product);
      case "pub": return this.perform("publish", product);
      case "hide": return this.perform("hide", product);
      case "addimg": return this.askPhotos(product, false);
      case "repimg": return this.askPhotos(product, true);
      default: return this.show(product);
    }
  }

  private async draftButton(token: string, action: string) {
    if (action === "restore") {
      const kept = this.state.discarded;
      if (kept?.token !== token || this.state.draft) return this.stale();
      this.clearButtons = true;
      this.state.draft = kept;
      this.state.discarded = undefined;
      return this.askNext();
    }
    const draft = this.state.draft;
    if (draft?.token !== token) return this.stale();
    this.clearButtons = true;
    this.state.step = undefined;
    if (action.startsWith("f.")) { draft.asking = action.slice(2) as EditField; draft.returning = true; return this.askNext(); }
    if (action.startsWith("v.")) {
      const [, field, value] = action.split(".") as [string, EditField, string];
      // A button from an earlier question corrects that answer without moving the current question.
      return this.merge(await this.choiceValue(field, value));
    }
    if (action.startsWith("x.")) {
      draft.images.splice(Number(action.slice(2)), 1);
      if (!draft.images.length) draft.skipped.push("images");
      draft.asking = undefined;
      return this.askNext(this.t.photoRemoved);
    }
    const [step, field] = action.split(".");
    if ((step === "skip" || step === "back") && field !== draft.asking) return this.stale(); // From a question that was already answered.
    switch (step) {
      case "publish": return draft.asking || this.missing(draft) ? this.askNext() : this.save("published");
      case "edit": return this.draftMenu();
      case "cancel": return this.cancel();
      case "skip": return this.skip();
      case "back": return this.back();
      case "preview": draft.asking = undefined; return this.askNext();
      case "like": return this.takeGuess(true);
      case "typed": return this.takeGuess(false);
      case "continue": this.state.discarded = undefined; return this.askNext();
      case "over": {
        const next = this.state.discarded;
        this.state.draft = undefined;
        return this.startAdd(next?.fields ?? {}, next?.images ?? []);
      }
      default: return this.stale();
    }
  }
}
