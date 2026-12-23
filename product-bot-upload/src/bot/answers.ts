import { extractFields, subject, understand } from "../nlu/parse.js";
import { MONEY, NUMBER, capitalize, normalize, rx, splitList, toNumber, toSizes } from "../nlu/words.js";
import { type Field, type Fields, fieldSchemas } from "../product.js";
import type { EditField } from "./texts.js";

/** Checks values against the shared limits. Returns the first field that does not fit. */
export function validate(fields: Fields): { fields: Fields; bad?: Field } {
  const clean: Record<string, unknown> = {};
  let bad: Field | undefined;
  for (const [name, value] of Object.entries(fields) as [Field, unknown][]) {
    if (value === undefined) continue;
    const result = fieldSchemas[name].safeParse(value);
    if (result.success) clean[name] = result.data; else bad ??= name;
  }
  return { fields: clean as Fields, bad };
}

const QUESTION = rx("\\?\\s*$|^(?:what|why|how|who|when|where|which|can|could|do|does|should)(?:'?s)?»|«(?:কেন|কীভাবে|কিভাবে|kivabe|keno)»");

/** Reads the answer to one question. Extra details in the same message are picked up too. Null: not an answer. */
export function readAnswer(field: EditField, input: string, categories: string[]): Fields | null {
  const text = normalize(input);
  const raw = input.normalize("NFC").trim();
  if (field === "images") return null;
  if (field === "description") {
    const labelled = raw.match(rx("^«(?:description|বিবরণ)»\\s*(?:is|:|-)?\\s*([\\s\\S]+)$"));
    return { description: labelled ? labelled[1]! : raw };
  }
  if (field === "name") {
    if (!rx("[,\\n:=]|\\d\\s*(?:taka|tk|টাকা)|৳|^(?:its |the )?(?:name|নাম)»|^(?:add|create)»").test(text)) return { name: raw.replace(/^["“]|["”]$/g, "") };
    const command = understand(input, categories);
    if (command.intent === "add" && command.fields.name) return command.fields;
    const { fields, rest } = extractFields(text, categories);
    const name = fields.name ?? subject(rest.split(/[¦,]/).find((part) => subject(part)) ?? "");
    return Object.keys(fields).length && name ? { ...fields, name } : { name: raw };
  }
  const { fields, rest } = extractFields(text, categories);
  if (fields[field] !== undefined) return fields;
  if (QUESTION.test(text)) return null;
  switch (field) {
    case "price": case "previousPrice": {
      const plain = text.match(rx(`^(?:it'?s |its |only |about )?${MONEY}[.।\\s]*$`)) ?? rest.match(rx(`^[\\s¦,]*${NUMBER}[\\s¦,.।]*$`));
      if (plain) return { ...fields, [field]: toNumber(plain[1]!) };
      return field === "previousPrice" && fields.price !== undefined ? { previousPrice: fields.price } : null;
    }
    case "stock": {
      const plain = text.match(rx("^(?:only |about |we have |i have |মাত্র )?(\\d[\\d,]*)(?:\\s*[\\p{L}\\p{M}]+){0,2}[.।\\s]*$"));
      return plain ? { ...fields, stock: toNumber(plain[1]!) } : null;
    }
    case "featured": case "newArrival":
      if (rx("^(?:yes|y|yeah|yep|sure|ok|হ্যাঁ|হ্যা|হা|জি|জ্বি|ha|hae|hya|haa|ji)»").test(text)) return { [field]: true };
      if (rx("^(?:no|n|nope|not|না|na|nah)»").test(text)) return { [field]: false };
      return null;
    case "sizes": {
      const sizes = toSizes(text.replace(rx("^«(?:only|just|we have|i have|available|sizes?|সাইজ|শুধু)»\\s*:?\\s*|\\s*«(?:are |is )?(?:available|only|sizes?|আছে|সাইজ|ache|ase)»[.।]*$", "giu"), "").trim());
      return sizes.length ? { ...fields, sizes } : null;
    }
    case "colors": {
      const colors = splitList(text.replace(rx("\\s*«(?:colou?rs?|available|আছে|ache|ase|রঙ|রং)»", "giu"), "")).map(capitalize);
      return colors.length ? { ...fields, colors } : null;
    }
    case "category": case "subcategory": {
      const name = raw.replace(rx("^(?:it'?s |in |under |the |put it in )+"), "").replace(rx("\\s*«(?:category|sub-?category|ক্যাটাগরি|সাবক্যাটাগরি)»[.।]*$"), "").replace(/[.।]$/, "").trim();
      return name && !name.includes("\n") ? { [field]: categories.find((known) => known.toLowerCase() === name.toLowerCase()) ?? (name === name.toLowerCase() ? capitalize(name) : name) } : null;
    }
  }
}
