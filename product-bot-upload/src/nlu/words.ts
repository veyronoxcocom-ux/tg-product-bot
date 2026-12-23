/**
 * Small regular-expression helpers. «  and  » mark the start and end of a word in any script,
 * because \b only knows Latin letters. Both patterns and messages are compared in NFC form.
 */
const START = "(?<![\\p{L}\\p{M}\\p{N}_])", END = "(?![\\p{L}\\p{M}\\p{N}_])";
export const rx = (source: string, flags = "iu") => new RegExp(source.normalize("NFC").replaceAll("«", START).replaceAll("»", END), flags);

/** Same text with plain digits, quotes and spaces, so rules only deal with one form. */
export function normalize(text: string): string {
  return text.normalize("NFC")
    .replace(/[০-৯]/g, (digit) => String(digit.charCodeAt(0) - 0x09e6))
    .replace(/[\u200b\u200e\u200f\ufeff]/g, "").replace(/[“”„]/g, '"').replace(/[‘’`]/g, "'")
    .replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").trim();
}

export const CURRENCY = "(?:taka[rsy]?|tk\\.?|bdt|৳|টাকায়|টাকার|টাকা|/-|/=|usd|\\$)";
export const NUMBER = "(\\d[\\d,]*(?:\\.\\d+)?(?:\\s?k)?)";
export const MONEY = `(?:${CURRENCY}\\s*)?${NUMBER}(?:\\s*${CURRENCY})?»`;

/** "1,200", "1.2k" and "850" as numbers. */
export function toNumber(text: string): number {
  const thousand = /k\s*$/i.test(text);
  return Number(text.replace(/[,\s]|k\s*$/gi, "")) * (thousand ? 1000 : 1);
}

export const splitList = (text: string) => text.split(rx("\\s*(?:[,;/&|+\\n]|«and»|«or»|«ও»|«এবং»|«আর»|«ar»)\\s*", "giu")).map((item) => item.replace(/^[\s.•*-]+|[\s.।]+$/g, "")).filter(Boolean);

const SIZE = "(?:\\d?x{0,4}[sl]|xxs|m|free size|one size|ফ্রি সাইজ)";
const JOIN = "\\s*(?:[,/&|]|«and»|«ও»|«এবং»|«ar»|\\s)\\s*";
export const SIZE_LIST = `«${SIZE}»(?:${JOIN}«${SIZE}»)*`;
export const SIZE_PAIR = `«${SIZE}»(?:${JOIN}«${SIZE}»)+`;
const LETTERS = ["XXS", "XS", "S", "M", "L", "XL", "XXL", "XXXL", "4XL", "5XL"];

/** "m, l & xl", "S to XL", "38-42" or "Free size" as a list of sizes. */
export function toSizes(text: string): string[] {
  const range = text.trim().match(rx("^(\\w+)\\s*(?:-|–|to|থেকে|theke)\\s*(\\w+)$"));
  if (range) {
    const [from, to] = [range[1]!.toUpperCase(), range[2]!.toUpperCase()];
    const [a, b] = [LETTERS.indexOf(from), LETTERS.indexOf(to)];
    if (a >= 0 && b > a) return LETTERS.slice(a, b + 1);
    const [low, high] = [Number(from), Number(to)];
    if (Number.isInteger(low) && high > low && high - low <= 30) {
      const step = low >= 26 && low % 2 === 0 && high % 2 === 0 && high - low >= 4 && low < 34 ? 2 : 1; // Waist sizes go 28, 30, 32.
      return Array.from({ length: Math.floor((high - low) / step) + 1 }, (_, i) => String(low + i * step));
    }
  }
  const items = splitList(text).flatMap((item) => item.split(/\s+/).every((part) => rx(`^(?:${SIZE}|\\d{1,3}(?:\\.5)?)$`).test(part)) ? item.split(/\s+/) : [item]);
  return items.map((item) => (rx(`^${SIZE}$`).test(item) && !item.includes(" ") ? item.toUpperCase() : item));
}

export const capitalize = (text: string) => text.replace(/(^|[\s-])(\p{Ll})/gu, (_, gap: string, letter: string) => gap + letter.toUpperCase());
