import { z } from "zod";

/** One set of limits for the chat and the API. */
const line = (max: number) => z.string().transform((value) => value.replace(/\s+/g, " ").trim()).pipe(z.string().min(1).max(max));
const list = (max: number) => z.array(line(max)).max(30).transform((values) => {
  const seen = new Set<string>();
  return values.filter((value) => !seen.has(value.toLowerCase()) && seen.add(value.toLowerCase()));
});
const money = z.number().positive().max(99_999_999).transform((value) => Math.round(value * 100) / 100).pipe(z.number().positive());

export const STATUSES = ["draft", "published", "hidden"] as const;
export type Status = (typeof STATUSES)[number];

export const fieldSchemas = {
  name: line(120),
  price: money,
  previousPrice: money.nullable(),
  category: line(60),
  subcategory: line(60).nullable(),
  description: z.string().max(3000).transform((value) => value.trim()),
  sizes: list(20),
  colors: list(40),
  stock: z.number().int().min(0).max(1_000_000).nullable(),
  featured: z.boolean(),
  newArrival: z.boolean(),
  status: z.enum(STATUSES),
};
export type Field = keyof typeof fieldSchemas;
export type Fields = { [K in Field]?: z.output<(typeof fieldSchemas)[K]> };

export interface ProductImage { id: string; storageKey: string; mime: string; telegramFileId: string | null }
export interface Product {
  id: number; name: string; price: number; previousPrice: number | null;
  category: { id: number; name: string } | null; subcategory: { id: number; name: string } | null;
  description: string; sizes: string[]; colors: string[]; stock: number | null;
  featured: boolean; newArrival: boolean; status: Status;
  images: ProductImage[]; createdAt: Date; updatedAt: Date;
}

/** Something the person asked for that cannot be done, with a code the chat and the API translate. */
export class CatalogError extends Error {
  constructor(public readonly code: "not_found" | "duplicate_name" | "category_required" | "previous_price_too_low" | "category_in_use" | "duplicate_category" | "category_not_found" | "subcategory_needs_category" | "cannot_undo" | "too_many_images", message: string, public readonly productId?: number) { super(message); }
}
