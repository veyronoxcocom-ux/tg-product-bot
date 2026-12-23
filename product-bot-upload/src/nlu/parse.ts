import type { Filter } from "../catalog.js";
import type { Fields } from "../product.js";
import { CURRENCY, MONEY, NUMBER, SIZE_LIST, SIZE_PAIR, capitalize, normalize, rx, splitList, toNumber, toSizes } from "./words.js";

export type Language = "en" | "bn";
export type Listing = Omit<Filter, "status"> & { status?: Filter["status"] };

/** What a message asks for. `target` is the product as the person named it; missing means "the one we were talking about". */
export type Command =
  | { intent: "add"; fields: Fields }
  | { intent: "update"; target?: string; fields: Fields; stockChange?: number; addTo?: ("sizes" | "colors")[]; removeFrom?: ("sizes" | "colors")[]; photos?: boolean }
  | { intent: "delete" | "open"; target?: string }
  | { intent: "publish" | "hide" | "saveDraft"; target?: string }
  | { intent: "list"; filter: Listing }
  | { intent: "categoryAdd"; name: string; parent?: string } | { intent: "categoryRename"; from: string; to: string } | { intent: "categoryDelete"; name: string }
  | { intent: "stats" | "categories" | "cancel" | "skip" | "back" | "undo" | "help" | "greeting" | "thanks" | "yes" | "no" }
  | { intent: "unknown"; fields: Fields; text: string };
export type Understood = Command & { language?: Language };

/* ---------- Fields ---------- */

const IS = "\\s*(?:(?:ta|টা|টি)»\\s*)?(?:is|are|was|to|as|of|at|available|:|=|হবে|হলো|ছিল|এখন|hobe|holo|chilo|koro)?\\s*[:=]?\\s*";
const PREVIOUS = "«(?:previous|old|regular|original|before|ager|আগের|পুরনো|পুরোনো|পুরাতন|রেগুলার)»";
const PRICE = "«(?:prices?|cost|rate|dam|daam|দামটা|দাম|মূল্য|প্রাইস)»";
const STOCK = "«(?:stock|quantity|qty|inventory|স্টক|পরিমাণ)»(?:\\s*«(?:quantity|qty|count|level)»)?";
const COUNT = "(?:pcs|pieces|piece|pc|items|item|units|unit|পিস|টি|টা|ta|ti|pis)";
const SIZES = "«(?:sizes?|সাইজগুলো|সাইজ)»";
const COLORS = "«(?:colou?rs?|রঙ|রং|কালার|rong)»";
const DO = rx("\\s*«(?:koro|kore dao|korun|kore daw|করো|করে দাও|করুন|করে দিন)»[.।]*$");
const YES = "(?:yes|true|on|হ্যাঁ|হ্যা|ha|hae|hya)", NO = "(?:no|false|off|না|na)";
const FEATURED = "«(?:featured?|ফিচার্ড|ফিচারড)»", ARRIVAL = "«(?:new[ -]arrivals?|নিউ অ্যারাইভাল|নতুন আগমন)»";
/** A value runs until a comma, a new line, a mark left by an earlier rule, or the next field's name. */
const VALUE = `([^¦,;\\n]+?)(?=\\s*(?:[¦,;\\n।]|\\.(?:\\s|$)|$|«(?:with|and)»|${PRICE}|${STOCK}|${SIZES}|${COLORS}|«(?:category|ক্যাটাগরি)))`;

/** "Stock update kore 15 koro" and "দাম বদলে ৯০০ করো" mean "stock 15" and "price 900". */
const CHANGE_TO = rx(`(${PRICE}|${STOCK}|${SIZES}|${COLORS}|«(?:category|ক্যাটাগরি)»)\\s*«(?:ta |টা )?(?:(?:update|change|edit|আপডেট|পরিবর্তন|চেঞ্জ|বদল|এডিট)\\s+(?:kore|করে)|bodle|বদলে|পাল্টে|palte)»\\s*`, "giu");

export interface Extracted { fields: Fields; rest: string; stockChange?: number }

/** Pulls every field it recognises out of a message and returns what is left over. */
export function extractFields(input: string, categories: string[] = []): Extracted {
  const fields: Fields = {};
  const result: Extracted = { fields, rest: normalize(input).replace(CHANGE_TO, "$1 ") };
  const take = (source: string, use: (...groups: string[]) => void | false) => {
    const match = rx(source).exec(result.rest);
    if (!match || use(...match.slice(1).map((group) => group ?? "")) === false) return false;
    result.rest = `${result.rest.slice(0, match.index)} ¦ ${result.rest.slice(match.index + match[0].length)}`;
    return true;
  };

  take(`«(?:description|details|desc|বিবরণ|বর্ণনা|ডেসক্রিপশন|biboron)»\\s*(?:is|to|:|=|-)\\s*([\\s\\S]+?)(?=\\n\\s*(?:name|price|previous price|old price|category|subcategory|sizes?|colou?rs?|stock|featured|new arrival)\\s*[:=]|$)`, (text) => { fields.description = text.trim(); });

  // Prices. "Previous" first, because "previous price" also contains "price".
  take(`«(?:remove|clear|delete|no)»\\s*(?:the\\s+)?${PREVIOUS}\\s*${PRICE}`, () => { fields.previousPrice = null; })
    || take(`${PREVIOUS}\\s*(?:${PRICE})?${IS}${MONEY}`, (value) => { fields.previousPrice = toNumber(value); })
    || take(`«was»\\s*${MONEY}`, (value) => { fields.previousPrice = toNumber(value); });
  if (fields.previousPrice === undefined && rx("«(?:remove|clear|delete|মুছে|ডিলিট|বাদ|muche|bad)»").test(result.rest)) take(`${PREVIOUS}\\s*(?:${PRICE})`, () => { fields.previousPrice = null; });
  take(`${PRICE}\\s*(?:from\\s*)?${MONEY}\\s*(?:to|theke|থেকে)\\s*${MONEY}`, (_, value) => { fields.price = toNumber(value!); });
  if (fields.price === undefined) {
    const discount = "«(?:discount(?:ed)?|offer|sale|ডিসকাউন্ট|অফার)»";
    take(`${MONEY}[\\s,]*(?:«(?:but|with|and|kintu|কিন্তু)»\\s*)?${discount}\\s*(?:${PRICE})?${IS}${MONEY}`, (before, now) => {
      if (toNumber(now!) >= toNumber(before!)) return false;
      fields.previousPrice = toNumber(before!); fields.price = toNumber(now!);
    });
    if (fields.price === undefined) take(`${discount}\\s*${PRICE}${IS}${MONEY}`, (value) => { fields.price = toNumber(value); });
  }
  if (fields.price === undefined) take(`${PRICE}${IS}${MONEY}`, (value) => { fields.price = toNumber(value); });
  if (fields.price === undefined) take(`(?:«(?:for|at|only)»\\s*)?${CURRENCY}\\s*${NUMBER}»`, (value) => { fields.price = toNumber(value); });
  if (fields.price === undefined) take(`(?:«(?:for|at|only)»\\s*)?«${NUMBER}\\s*${CURRENCY}(?!\\p{L})`, (value) => { fields.price = toNumber(value); });
  if (fields.price === undefined) take(`«(?:for|at)»\\s*${NUMBER}»(?!\\s*(?:%|${COUNT}|months?|years?|people|persons?))`, (value) => { fields.price = toNumber(value); });

  // Stock, either a new total or a change to it.
  take("«(?:out of stock|sold out|স্টক শেষ|স্টক আউট|stock out|stock shesh)»", () => { fields.stock = 0; })
    || take("«(?:unlimited stock|unlimited|don't track stock|আনলিমিটেড)»", () => { fields.stock = null; })
    || take(`«(?:increase|raise)\\s+(?:the\\s+)?${STOCK}\\s+by»\\s*(\\d+)»`, (value) => { result.stockChange = Number(value); })
    || take(`«(add|plus|restock(?:ed)?|received|got|আরও|আরো|aro)»\\s*(\\d+)»((?:\\s*(?:«more»|${COUNT}»|«(?:in|to|into|the)»|${STOCK}(?:\\s*«(?:এ|e|te)»)?|স্টকে))*)`, (verb, value, tail) => {
      // "Add 5 mugs" names a product; "add 5 more" and "add 5 to stock" change the count.
      if (/^(?:add|plus|got)$/i.test(verb!) && !rx(`«more»|${STOCK}|স্টকে`).test(tail!)) return false;
      result.stockChange = Number(value);
    })
    || take(`«(\\d+)»\\s*(?:${COUNT}»)?\\s*«more»(?:\\s*(?:${COUNT}»|«(?:in|to|the)»|${STOCK}))*`, (value) => { result.stockChange = Number(value); })
    || take(`«(?:sold|reduce\\s+(?:the\\s+)?${STOCK}\\s+by|decrease\\s+(?:the\\s+)?${STOCK}\\s+by)»\\s*(\\d+)»\\s*(?:${COUNT}»)?`, (value) => { result.stockChange = -Number(value); })
    || take(`«(\\d+)\\s*(?:${COUNT}»)?\\s*«(?:sold|বিক্রি|bikri|sell)»(?:\\s*«(?:হয়েছে|হইছে|hoyeche|hoise|hoiche|koreci|korechi|করেছি|হলো|holo)»)?`, (value) => { result.stockChange = -Number(value); })
    || take(`${STOCK}${IS}(\\d[\\d,]*)»(?:\\s*${COUNT}»)?`, (value) => { fields.stock = toNumber(value); })
    || take(`«(\\d[\\d,]*)\\s*(?:${COUNT}»)?\\s*(?:are\\s+)?(?:«in»\\s*)?(?:${STOCK}(?:\\s*(?:এ|e|te))?|স্টকে|«(?:available|left)»)(?:\\s*«(?:আছে|ache|ase)»)?`, (value) => { fields.stock = toNumber(value); })
    || take(`«(\\d[\\d,]*)\\s*${COUNT}»(?:\\s*«(?:আছে|ache|ase)»)?`, (value) => { fields.stock = toNumber(value); });

  // Yes/no fields. Before the colours, which can be a long list.
  for (const [field, word] of [["featured", FEATURED], ["newArrival", ARRIVAL]] as const) {
    take(`(?:«(?:not|un|non|remove from|remove|no longer|isn't)»[ -]?)(?:«(?:a|the)» )?${word}|${word}\\s*(?:is|:|=)?\\s*«${NO}»|«unfeatured?»`, () => { fields[field] = false; })
      || take(`(?:«(?:is|as|to|mark as|and)»\\s*)?(?:«(?:a|the)» )?${word}(?:\\s*(?:is|:|=)?\\s*«${YES}»)?`, () => { fields[field] = true; });
  }

  // Sizes and colours.
  take(`${SIZES}${IS}(${SIZE_LIST}\\s*(?:-|–|to|থেকে|theke)\\s*${SIZE_LIST}|${SIZE_LIST}|\\d{1,3}(?:\\.5)?(?:\\s*(?:[,/&–-]|«(?:to|and|ও)»|\\s)\\s*\\d{1,3}(?:\\.5)?»)*)»`, (value) => { fields.sizes = toSizes(value); })
    || take(`${SIZES}\\s*(?:are|is|:|=)\\s*${VALUE}`, (value) => { fields.sizes = toSizes(value); })
    || take(`(?:«(?:in|available in)»\\s*)?(${SIZE_PAIR})(?:\\s*${SIZES})?`, (value) => { fields.sizes = toSizes(value); })
    || take(`(${SIZE_LIST})\\s*${SIZES}`, (value) => { fields.sizes = toSizes(value); });
  take(`${COLORS}${IS}([^¦;\\n.।]+?)(?=\\s*(?:[¦;\\n.।]|$|«with»|«(?:in|to|from) (?:the )?(?!\\w+,)|«(?:category|ক্যাটাগরি)|«(?:koro|করো|করুন|দাও|dao)))`, (value) => {
    const colors = splitList(value).filter((color) => color.split(" ").length <= 3);
    if (!colors.length) return false;
    fields.colors = colors.map(capitalize);
  });

  // Categories.
  take(`«(?:sub[ -]?category|সাবক্যাটাগরি|সাব ক্যাটাগরি)»${IS}${VALUE}`, (value) => { fields.subcategory = capitalize(value.trim()); });
  const known = [...categories].sort((a, b) => b.length - a.length).map((name) => normalize(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const CATEGORY = "«(?:category|ক্যাটাগরিতে|ক্যাটাগরির|ক্যাটাগরি|catagory|categori)»(?:\\s*(?:তে|র|te|r|er))?»";
  const place = "«(?:in|into|under|to|from)»\\s*(?:the\\s+)?";
  if (known.length) take(`(?:${place})?«(${known.join("|")})»(?:\\s*(?:এর|er))?\\s*${CATEGORY}`, (value) => { fields.category = value; })
    || take(`${CATEGORY}${IS}«(${known.join("|")})»`, (value) => { fields.category = value; })
    || take(`${place}«(${known.join("|")})»`, (value) => { fields.category = value; });
  if (!fields.category) take(`${place}((?:(?!${place})[^¦,;\\n])+?)\\s+${CATEGORY}`, (value) => { fields.category = capitalize(value.trim()); })
    || take(`${CATEGORY}${IS}${VALUE}`, (value) => { fields.category = capitalize(value.replace(DO, "").trim()); })
    || take(`«([\\p{L}\\p{M}\\p{N}-]+)\\s+${CATEGORY}`, (value) => { fields.category = capitalize(value.trim()); });
  if (fields.category) fields.category = categories.find((name) => name.toLowerCase() === fields.category!.toLowerCase()) ?? fields.category;

  take(`(?:^|[¦\\n,]\\s*|«(?:its|the|with|product|প্রোডাক্টের|rename)»\\s*)«(?:name|title|নাম|naam)»${IS}(?:"([^"]+)"|${VALUE})`, (quoted, value) => { fields.name = (quoted || value)!.trim(); })
    || take(`«(?:called|named)»\\s*(?:"([^"]+)"|${VALUE})`, (quoted, value) => { fields.name = (quoted || value)!.trim(); });
  // "Nike Air Max 90, 5500, stock 4": a number standing alone between commas is the price.
  if (fields.price === undefined && result.rest.trim() !== normalize(input)) take(`(?<=[¦,]\\s*)${NUMBER}(?=\\s*(?:[¦,]|$))`, (value) => { fields.price = toNumber(value); });
  else if (fields.price === undefined) take(`(?<=^[^,\\n]*\\p{L}[^,\\n]*,\\s*)${NUMBER}(?=\\s*(?:,|$))`, (value) => { fields.price = toNumber(value); });
  return result;
}

const COLOR = rx("^(?:(?:light|dark|navy|sky|off|hot|matte|jet) ?)?(?:black|white|red|blue|green|yellow|orange|pink|purple|brown|gr[ae]y|silver|gold(?:en)?|beige|navy|maroon|olive|cream|khaki|teal|charcoal)$");
const tidyName = (name: string) => (name === name.toLowerCase() ? capitalize(name) : name);

/**
 * A pasted product post: the first line is the name, short lines such as "Price: 700" or "Stock 20"
 * are fields, and every other line is kept word for word as the description.
 */
export function readPost(input: string, categories: string[] = []): Fields | null {
  const lines = input.normalize("NFC").split("\n").map((line) => line.trim());
  const filled = lines.filter(Boolean);
  if (filled.length < 3) return null;
  const isCommand = (line: string) => VERB.add.test(line) && !subject(extractFields(line).rest);
  const start = lines.findIndex((line) => line && !isCommand(normalize(line)));
  if (start < 0) return null;
  const first = extractFields(lines[start]!, categories);
  const fields: Fields = { ...first.fields, name: first.fields.name ?? tidyName(subject(first.rest.split(/[¦,]/).find((part) => subject(part)) ?? "")) };
  if (!fields.name) return null;
  const text: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const plain = line.replace(/^[-•*–\s]+/, "");
    const found = plain.length <= 80 ? extractFields(plain, categories) : null;
    if (found && Object.keys(found.fields).length && !subject(found.rest)) Object.assign(fields, { ...found.fields, name: found.fields.name ?? fields.name });
    else text.push(line);
  }
  const description = text.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (description) fields.description = fields.description ? `${description}\n\n${fields.description}` : description;
  return fields;
}

/* ---------- What is left after the fields ---------- */

const NOISE = {
  shared: ["please", "pls", "plz", "can you", "could you", "i want to", "i need to", "hey", "ok", "okay", "the", "a", "an", "to", "of", "for", "with", "and", "in", "it", "its", "it's", "is", "are", "at", "on", "from", "by", "as", "my", "new", "this", "that", "one", "last one", "we", "we've", "i", "i've", "product", "products", "item", "all", "¦", "price", "stock", "quantity", "size", "sizes", "color", "colour", "colors", "colours", "category", "name", "now",
    "একটা", "একটি", "একটু", "নতুন", "প্রোডাক্টের", "প্রোডাক্টটা", "প্রোডাক্টটি", "প্রোডাক্ট", "পণ্যের", "পণ্যটি", "পণ্য", "এর", "এটার", "এটা", "এটি", "ওটা", "ওটার", "এই", "ওই", "সব", "দাম", "টা", "টি", "ও", "এবং", "আমার", "দিয়ে", "প্লিজ",
    "ekta", "akta", "ekti", "notun", "er", "ta", "ti", "eta", "etar", "ei", "oi", "ota", "otar", "sob", "dam", "amar", "diye", "ar"],
  verbs: ["add", "create", "insert", "upload", "change", "update", "set", "edit", "modify", "make", "rename", "mark", "move", "put", "increase", "decrease", "reduce", "delete", "remove", "publish", "hide", "unpublish", "show", "find", "search", "open", "view", "list", "display", "see", "get", "replace", "me", "us", "details", "sold", "more", "about", "look", "photo", "photos", "image", "images", "picture", "pictures",
    "যোগ", "অ্যাড", "এড", "করো", "করুন", "কর", "করে", "করতে", "চাই", "দাও", "দিন", "দেও", "হবে", "আপডেট", "পরিবর্তন", "চেঞ্জ", "বদলাও", "বদলে", "বদল", "এডিট", "সেট", "ডিলিট", "মুছে", "মুছো", "মুছুন", "ফেলো", "ফেলুন", "দেখাও", "দেখান", "দেখাতে", "দেখি", "খুঁজো", "খুঁজুন", "খোঁজো", "খুঁজে", "বের", "পাবলিশ", "প্রকাশ", "হাইড", "লুকাও", "ছবি", "ছবিটা", "বাদ",
    "korbo", "করব", "করবো", "jog", "koro", "korun", "kor", "kore", "korte", "chai", "dao", "din", "dew", "daw", "hobe", "bodlao", "bodle", "change", "muche", "felo", "dekhao", "dekhan", "dekhaw", "dekhi", "khujo", "khojo", "khuje", "ber", "chobi", "bad", "lukao"],
};
const noise = (words: string[]) => words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).sort((a, b) => b.length - a.length).join("|");
const EDGES = rx(`^(?:[\\s¦,.;:!?।"'-]+|«(?:${noise([...NOISE.shared, ...NOISE.verbs])})»)+|(?:[\\s¦,.;:!?।"'-]+|«(?:${noise([...NOISE.shared, ...NOISE.verbs])})»)+$`, "giu");

/** Removes command words from both ends, leaving the product's name. A quoted name is taken as it is. */
export function subject(rest: string): string {
  const quoted = rest.match(/"([^"]+)"/)?.[1];
  if (quoted) return quoted.trim();
  // "Add New Balance 550": a capital N is part of the name, unlike in "add a new hoodie".
  return rest.replace(/\bNew (?=\p{Lu})/gu, "N\u0001ew ").replace(EDGES, " ").replaceAll("\u0001", "").replace(/'s(?=\s|$)/gi, "").replace(/\s*¦[\s¦]*/g, " ").replace(/\s+/g, " ").trim();
}
/** "হুডির" and "hoodie er" mean "of the hoodie". */
export const withoutSuffix = (text: string) => text.replace(rx("(?:\\s*(?:টির|টার|গুলো|এর|টি|টা|তে|টাতে|কে)|(?<=[\\p{L}\\p{M}]{3})(?:র|ের))$"), "").replace(/\s+(?:er|tar|ta|ti|te|tate|ke)$/i, "").replace(/(?<=[a-z]{3})s$/i, "").trim();

/* ---------- Intentions ---------- */

const whole = (words: string) => rx(`^(?:${words})[\\s.!?।]*$`);
const SHORT: [Command["intent"] & ("cancel" | "skip" | "back" | "undo" | "help" | "greeting" | "thanks" | "yes" | "no" | "publish" | "hide" | "saveDraft" | "stats" | "categories"), RegExp][] = [
  ["cancel", whole("cancel(?: it| this| that)?|stop|never ?mind|forget it|abort|quit|বাতিল(?: করো| করুন| কর)?|ক্যানসেল(?: করো)?|(?:cancel|batil) (?:koro|kore dao|korun)|থাক|thak")],
  ["skip", whole("skip(?: it| this)?|none|nothing|no need|not now|later|pass|n/?a|-|নেই|নাই|লাগবে না|দরকার নেই|স্কিপ(?: করো)?|বাদ(?: দিন| দাও)?|bad (?:din|dao|dew)|nei|nai|lagbe na|dorkar nei|skip koro|pore dibo|পরে দিব|পরে দেবো")],
  ["back", whole("(?:go )?back|previous question|পেছনে|আগের প্রশ্ন|আগেরটা|ager ta|pichone")],
  ["undo", whole("undo(?: that| it| this| last change)?|revert(?: it| that)?|আনডু(?: করো)?|আগের মতো করো|ফিরিয়ে আনো|undo koro|ager moto koro|firiye ano")],
  ["help", whole("help(?: me)?|what can you do|how does this work|commands|সাহায্য|হেল্প|কী করতে পারো|কি করতে পারো|ki korte paro|sahajjo")],
  ["greeting", whole("hi|hello|hey|salam|assalamu alaikum|assalamualaikum|good (?:morning|evening|afternoon)|হাই|হ্যালো|সালাম|আসসালামু আলাইকুম|কেমন আছো|kemon acho")],
  ["thanks", whole("thanks?(?: you)?(?: so much)?|great|nice|good|ধন্যবাদ|থ্যাংকস|dhonnobad|sundor|darun")],
  ["yes", whole("y|yes(?: please)?|yeah|yep|sure|ok(?:ay)?|confirm(?:ed)?|correct|right|do it|go ahead|হ্যাঁ|হ্যা|হা|জি|জ্বি|ঠিক আছে|ঠিক|আচ্ছা|ha|hae|haa|hya|ji|thik ache|thik|accha|acha")],
  ["no", whole("n|no|nope|don't|not really|না|নাহ|na|nah")],
  ["publish", whole("publish(?: it| this| now)?|post(?: it)?|save(?: it)?|পাবলিশ(?: করো| করুন)?|প্রকাশ(?: করো| করুন)?|সেভ(?: করো)?|(?:publish|save) (?:koro|kore dao|korun)")],
  ["saveDraft", whole("(?:save|keep)(?: it| this)? as (?:a )?draft|draft|ড্রাফট(?: রাখো| করো)?|draft (?:koro|rakho)")],
  ["hide", whole("(?:hide|unpublish)(?: it| this)?|লুকাও|হাইড(?: করো)?|hide koro")],
  ["stats", whole("(?:show |give )?(?:me )?(?:the |my )?(?:product |store )?(?:stats?|statistics|summary|report)|how many products(?: do i have| are there)?|পরিসংখ্যান(?: দেখাও)?|হিসাব(?: দেখাও)?|(?:আমার )?(?:মোট )?কয়টা প্রোডাক্ট আছে|মোট কত প্রোডাক্ট|(?:amar )?(?:koyta|koto|koto gulo) product ache|hisab(?: dekhao)?")],
  ["categories", whole("(?:show |list |view |manage )?(?:me )?(?:the |my |all )*(?:categories|category list)|(?:সব )?ক্যাটাগরি(?:গুলো)?(?: দেখাও)?|(?:sob )?category(?: gulo)?(?: dekhao)?")],
];

const VERB = {
  add: rx("«(?:add|create|insert|new product)»|«(?:যোগ|অ্যাড|এড)»|নতুন (?:একটা |একটি )?(?:প্রোডাক্ট|পণ্য)|«(?:jog|notun (?:ekta |akta )?product)»"),
  delete: rx("«(?:delete|remove|erase)»|«(?:ডিলিট|মুছে|মুছো|মুছুন|মুছ)»|বাদ দাও|«(?:muche|mucho|bad dao)»"),
  update: rx("«(?:change|update|set|edit|modify|make|rename|mark|move|put|increase|decrease|reduce|sold|replace|restock)»|«(?:পরিবর্তন|আপডেট|চেঞ্জ|বদলাও|বদলে|বদল|এডিট|সেট|করো|করুন|করে দাও|বিক্রি)»|«(?:bodlao|bodle|koro|kore dao|korun|kore daw|kore dew|bikri|hobe)»"),
  list: rx("^(?:please |can you |could you )?(?:show|list|view|display|see|find|search|look for|get|open)»|^what(?:'?s| is| do i have) in»|^(?:which|what|how many)(?!').*«(?:products?|items?|stock|have|sizes?|categor(?:y|ies))»|«(?:দেখাও|দেখান|দেখি|খুঁজো|খুঁজুন|খোঁজো|খুঁজে|কী কী|কি কি|কোন কোন)»|«(?:dekhao|dekhan|dekhaw|dekhi|khujo|khojo|khuje|ki ki|kon kon)»"),
};
const BANGLA = /[\u0980-\u09ff]/, BANGLISH = rx("«(?:koro|korun|kore|dao|daw|dew|dekhao|dekhan|dekhaw|dekhi|khujo|khuje|ache|ase|nei|nai|lagbe|amar|eta|etar|ekta|akta|jog|bodlao|bodle|dam|notun|muche|bikri|koyta|hobe|thik|hae|kemon|dhonnobad|batil|er dam)»");

/** Filters in a request such as "show featured hoodies under 1000". */
function parseListing(text: string, categories: string[]): Listing {
  const filter: Listing = {};
  let rest = text;
  const take = (source: string, use: (...groups: string[]) => void) => {
    const match = rx(source).exec(rest);
    if (!match) return false;
    use(...match.slice(1).map((group) => group ?? ""));
    rest = `${rest.slice(0, match.index)} ¦ ${rest.slice(match.index + match[0].length)}`;
    return true;
  };
  const below = "«(?:under|below|less than|cheaper than|up to|within|max(?:imum)?)»", above = "«(?:over|above|more than|at least|from|min(?:imum)?)»";
  take(`«between»\\s*${MONEY}\\s*(?:and|to|-)\\s*${MONEY}`, (low, high) => { filter.minPrice = toNumber(low!); filter.maxPrice = toNumber(high!); });
  take(`(?:${PRICE}\\s*)?${below}\\s*${MONEY}`, (value) => { filter.maxPrice = toNumber(value); }) || take(`${MONEY}\\s*(?:er|এর|র)?\\s*«(?:নিচে|নীচে|কমে|কম|niche|kome|kom|moddhe|মধ্যে)»`, (value) => { filter.maxPrice = toNumber(value); });
  take(`(?:${PRICE}\\s*)?${above}\\s*${MONEY}`, (value) => { filter.minPrice = toNumber(value); }) || take(`${MONEY}\\s*(?:er|এর|র)?\\s*«(?:উপরে|ওপরে|বেশি|upore|beshi)»`, (value) => { filter.minPrice = toNumber(value); });
  take("«(?:out of stock|sold out|stock out|no stock|স্টক শেষ|স্টক নেই|স্টক আউট|stock nei|stock nai|stock shesh)»", () => { filter.stock = "out"; })
    || take("«(?:low stock|low in stock|running low|almost sold out|কম স্টক|স্টক কম|kom stock|stock kom)»", () => { filter.stock = "low"; })
    || take("«(?:in stock|available|স্টকে আছে|stock e ache)»", () => { filter.stock = "in"; });
  take(FEATURED, () => { filter.featured = true; });
  take(ARRIVAL, () => { filter.newArrival = true; });
  take("«(?:hidden|লুকানো)»", () => { filter.status = "hidden"; }) || take("«(?:drafts?|unpublished|ড্রাফট)»", () => { filter.status = "draft"; }) || take("«(?:published|live|পাবলিশড)»", () => { filter.status = "published"; });
  take("«(?:cheapest|lowest price|সস্তা|sosta)»(?: first)?", () => { filter.sort = "price_asc"; }) || take("«(?:most expensive|highest price|দামি|dami)»(?: first)?", () => { filter.sort = "price_desc"; }) || take("«(?:newest|latest|recent|সর্বশেষ)»(?: first)?", () => { filter.sort = "newest"; });
  const { fields, rest: left } = extractFields(rest, categories);
  if (fields.category) filter.category = fields.category;
  const query = subject(left.replace(rx("«(?:have|has|do|i|we|there|got|any|costing|priced|which|what's|whats|what|how many|ki|ki ki|kon kon|koyta|ache|ase|gulo|আছে|কী কী|কি কি|কোন কোন|কোন|গুলো|কয়টা|প্রোডাক্টগুলো|er|that|only|first)»", "giu"), " ").replace(rx("«(?:products?|items?|প্রোডাক্ট|পণ্য)»", "giu"), " "));
  if (query) filter.q = query;
  return filter;
}

/** Works out what a message asks for, without any outside service. */
export function understand(input: string, categories: string[] = []): Understood {
  const text = normalize(input);
  const language: Language | undefined = BANGLA.test(text) || BANGLISH.test(text) ? "bn" : undefined;
  const answer = (command: Command): Understood => ({ ...command, language: language ?? (command.intent === "unknown" || ["yes", "no", "skip", "cancel"].includes(command.intent) ? undefined : "en") });
  for (const [intent, pattern] of SHORT) if (pattern.test(text)) return answer({ intent } as Command);

  const post = readPost(input, categories);
  if (post && (post.price !== undefined || post.description)) return answer({ intent: "add", fields: post });

  const target = (rest: string) => { const name = subject(rest); return name ? { target: name } : {}; };
  // "…the price of black hoodie to 950" says the same as "black hoodie … price to 950".
  const ordered = text.replace(rx("«(old price|previous price|regular price|prices?|stock quantity|stock|quantity|name|title|sub-?category|category|sizes?|colou?rs?|description|featured status)\\s+(?:of|for)\\s+(.+?)\\s+(?:is|to|as|=|:)\\s+([\\s\\S]+)$"), "$2 ¦ $1 to $3");

  const category = "(?:sub-?category|category|catagory|ক্যাটাগরি)";
  let match = rx(`^(?:please )?(?:rename|change)\\s+(?:the\\s+)?${category}\\s+"?(.+?)"?\\s+(?:to|as)\\s+"?(.+?)"?$`).exec(text);
  if (match && !/^(?:of|for)\b/i.test(match[1]!)) return answer({ intent: "categoryRename", from: match[1]!, to: match[2]! });
  match = rx(`^(?:please )?(?:delete|remove)\\s+(?:the\\s+)?${category}\\s+"?(.+?)"?$|^"?(.+?)"?\\s+${category}\\s*(?:টা |ta )?(?:delete|ডিলিট|মুছে)(?:\\s+(?:koro|করো|ফেলো|দাও|kore dao|felo))?$`).exec(text) ?? rx(`^(?:please )?(?:delete|remove)\\s+(?:the\\s+)?"?([^"]+?)"?\\s+${category}$`).exec(text);
  if (match) return answer({ intent: "categoryDelete", name: (match[1] ?? match[2])! });
  match = rx(`^(?:please )?(?:add|create|make)\\s+(?:a\\s+|the\\s+)?(?:new\\s+)?(?:sub-?)?category\\s*(?:called|named|:)?\\s+"?([^",]+?)"?(?:\\s+(?:under|in|to)\\s+"?(.+?)"?)?$|^(?:নতুন ক্যাটাগরি|notun category)\\s+(?:যোগ করো |jog koro |add koro )?"?(.+?)"?(?:\\s+(?:যোগ করো|jog koro|add koro|অ্যাড করো))?$`).exec(text);
  if (match) return answer({ intent: "categoryAdd", name: (match[1] ?? match[3])!, ...(match[2] ? { parent: match[2] } : {}) });

  match = rx("^(?:is|are|how much (?:is|are|for)|what(?:'s| is) the (?:price|stock) (?:of|for)|do (?:we|i) have|have we got)\\s+(?!there|any\\b)(.+?)(?:\\s+(?:available|in stock|left|now))?\\s*\\?*$|^(.+?)\\s*(?:(?:er |এর )?(?:দাম|dam|price|স্টক|stock|সাইজ|size) (?:কত|koto|ki|কী|কি)(?: ache| ase| আছে)?|(?:ki |কি )?(?:আছে|ache|ase)( ki| কি)?)\\s*\\?*$").exec(text);
  if (match && !rx(`«(?:products?|items?|প্রোডাক্ট|পণ্য)»|\\d\\s*${COUNT}?\\s*$`).test(match[1] ?? match[2]!)) {
    const name = subject(match[1] ?? match[2]!);
    return answer({ intent: "open", ...(name ? { target: name } : {}) });
  }

  const picture = rx("«(?:photos?|images?|pictures?|pics?|ছবি|ছবিটা|ছবিগুলো|chobi)»").test(text);
  const isList = VERB.list.test(text) && !rx("^(?:add|create|change|update|set|delete|remove|make)»").test(text);
  if (isList) {
    if (rx("«(?:categories|ক্যাটাগরিগুলো)»").test(text)) return answer({ intent: "categories" });
    const filter = parseListing(text, categories);
    const only = Object.keys(filter).every((name) => name === "q") && filter.q;
    if (only && rx("^(?:please )?(?:open|view|see|show me the|show the|details)»").test(text)) return answer({ intent: "open", target: filter.q! });
    return answer({ intent: "list", filter });
  }

  const extracted = extractFields(ordered, categories);
  const { fields, rest, stockChange } = extracted;
  const names = Object.keys(fields) as (keyof Fields)[];
  const listOnly = names.length > 0 && names.every((name) => name === "sizes" || name === "colors");
  const lists = names.filter((name): name is "sizes" | "colors" => name === "sizes" || name === "colors");

  if (picture && (VERB.update.test(text) || VERB.add.test(text) || VERB.delete.test(text)) && !names.length) return answer({ intent: "update", fields: {}, photos: true, ...target(rest) });
  if (VERB.delete.test(text)) {
    if (listOnly) return answer({ intent: "update", fields, removeFrom: lists, ...target(rest) });
    if (names.length && names.every((name) => ["previousPrice", "featured", "newArrival"].includes(name))) {
      if (fields.featured) fields.featured = false;
      if (fields.newArrival) fields.newArrival = false;
      return answer({ intent: "update", fields, ...target(rest) });
    }
    return answer({ intent: "delete", ...target(rest) });
  }
  if (stockChange !== undefined) return answer({ intent: "update", fields, stockChange, ...target(rest) });
  match = rx("^(?:please )?rename\\s+(?:the\\s+|product\\s+)?(.+?)\\s+(?:to|as)\\s+(.+)$").exec(text);
  if (match) return answer({ intent: "update", fields: { name: match[2]!.replace(/^"|"$/g, "") }, ...target(match[1]!) });
  if (rx("«(?:publish|পাবলিশ|প্রকাশ)»").test(text) && !names.length) return answer({ intent: "publish", ...target(rest) });
  if (rx("«(?:hide|unpublish|হাইড|লুকাও|lukao)»").test(text) && !names.length) return answer({ intent: "hide", ...target(rest) });
  if (VERB.add.test(text)) {
    if (listOnly) return answer({ intent: "update", fields, addTo: lists, ...target(rest) });
    // "…for 1200 taka in Clothing" or "…for 1200 taka in black". Only after another detail, because "Cap in Black" can be a name.
    let named = rest;
    const place = rx("(?<=¦\\s*)«(?:in|under)»\\s*(?:the\\s+)?([\\p{L}\\p{M}][\\p{L}\\p{M} &-]{1,40}?)(?=\\s*(?:[¦,;\\n.]|$))").exec(rest);
    if (place) {
      const words = splitList(place[1]!), areColors = words.every((word) => COLOR.test(word));
      if (areColors && !fields.colors) fields.colors = words.map(capitalize); else if (!areColors && !fields.category) fields.category = tidyName(place[1]!);
      named = rest.replace(place[0], "");
    }
    const name = subject(named);
    // "Add the black hoodie to featured" changes a product; "add a black hoodie, featured" makes one.
    if (names.length === 1 && (fields.featured || fields.newArrival) && /\bto (?:the )?(?:featured|new)/i.test(text)) return answer({ intent: "update", fields, ...(name ? { target: name } : {}) });
    return answer({ intent: "add", fields: { ...(name && !fields.name ? { name: tidyName(name) } : {}), ...fields } });
  }
  if (names.length && VERB.update.test(text)) return answer({ intent: "update", fields, ...target(rest) });
  if (VERB.update.test(text) && rx("^(?:please )?(?:edit|update|change|modify)»|«(?:এডিট|edit)»").test(text)) return answer({ intent: "update", fields, ...target(rest) });
  if (names.length && !subject(rest)) return answer({ intent: "update", fields });
  return answer({ intent: "unknown", fields, text: subject(rest) });
}
