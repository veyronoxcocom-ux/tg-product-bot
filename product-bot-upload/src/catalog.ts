import type { Db } from "./db.js";
import { CatalogError, type Fields, type Product, type ProductImage, type Status } from "./product.js";
import { MAX_IMAGES, type StoredImage } from "./storage.js";

/* ---------- Reading ---------- */

const PRODUCT = `
  select p.id, p.name, p.price, p.previous_price as "previousPrice", p.description, p.sizes, p.colors, p.stock,
    p.featured, p.new_arrival as "newArrival", p.status, p.created_at as "createdAt", p.updated_at as "updatedAt",
    case when c.id is not null then json_build_object('id', c.id, 'name', c.name) end as category,
    case when s.id is not null then json_build_object('id', s.id, 'name', s.name) end as subcategory,
    coalesce((select json_agg(json_build_object('id', i.id, 'storageKey', i.storage_key, 'mime', i.mime, 'telegramFileId', i.telegram_file_id) order by i.position, i.created_at)
      from product_images i where i.product_id = p.id and i.deleted_at is null), '[]') as images
  from products p left join categories c on c.id = p.category_id left join categories s on s.id = p.subcategory_id`;

export async function findProduct(db: Db, id: number): Promise<Product | null> {
  if (!Number.isInteger(id) || id < 1 || id > 2_147_483_647) return null;
  return (await db.query<Product>(`${PRODUCT} where p.id = $1 and p.deleted_at is null`, [id])).rows[0] ?? null;
}

export async function getProduct(db: Db, id: number): Promise<Product> {
  const product = await findProduct(db, id);
  if (!product) throw new CatalogError("not_found", `Product ${id} does not exist.`);
  return product;
}

export const SORTS = { newest: "p.created_at desc, p.id desc", oldest: "p.created_at, p.id", price_asc: "p.price, p.id", price_desc: "p.price desc, p.id", name: "p.name, p.id" } as const;
export interface Filter {
  q?: string; category?: string; subcategory?: string; status?: Status; featured?: boolean; newArrival?: boolean;
  stock?: "in" | "out" | "low"; minPrice?: number; maxPrice?: number; sort?: keyof typeof SORTS;
}
export const LOW_STOCK = 5;
const key = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
const like = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;

export async function listProducts(db: Db, filter: Filter = {}, page = 1, limit = 20): Promise<{ products: Product[]; total: number }> {
  const values: unknown[] = [], where = ["p.deleted_at is null"];
  const add = (clause: (place: string) => string, value: unknown) => { values.push(value); where.push(clause(`$${values.length}`)); };
  if (filter.category) add((v) => `c.name_key = ${v}`, key(filter.category));
  if (filter.subcategory) add((v) => `s.name_key = ${v}`, key(filter.subcategory));
  if (filter.status) add((v) => `p.status = ${v}`, filter.status);
  if (filter.featured !== undefined) add((v) => `p.featured = ${v}`, filter.featured);
  if (filter.newArrival !== undefined) add((v) => `p.new_arrival = ${v}`, filter.newArrival);
  if (filter.minPrice !== undefined) add((v) => `p.price >= ${v}`, filter.minPrice);
  if (filter.maxPrice !== undefined) add((v) => `p.price <= ${v}`, filter.maxPrice);
  if (filter.stock === "out") where.push("p.stock = 0");
  if (filter.stock === "in") where.push("(p.stock is null or p.stock > 0)");
  if (filter.stock === "low") where.push(`p.stock between 1 and ${LOW_STOCK}`);
  const run = async (extra: string, more: unknown[], order: string) => {
    const from = ` where ${where.join(" and ")}${extra}`;
    const all = [...values, ...more];
    const total = (await db.query<{ n: number }>(`select count(*)::int as n from products p left join categories c on c.id = p.category_id left join categories s on s.id = p.subcategory_id${from}`, all)).rows[0]!.n;
    const products = (await db.query<Product>(`${PRODUCT}${from} order by ${order} limit ${limit} offset ${(page - 1) * limit}`, all)).rows;
    return { products, total };
  };
  const order = SORTS[filter.sort ?? "newest"];
  const words = filter.q?.trim().split(/\s+/).filter(Boolean).slice(0, 8) ?? [];
  if (!words.length) return run("", [], order);
  // Every word must appear somewhere; if nothing fits, fall back to similar spelling.
  const text = "concat_ws(' ', p.id, p.name, c.name, s.name, array_to_string(p.colors, ' '), p.description)";
  const exact = await run(words.map((_, i) => ` and ${text} ilike $${values.length + i + 1}`).join(""), words.map(like), order);
  if (exact.total) return exact;
  const place = `$${values.length + 1}`;
  return run(` and word_similarity(${place}, p.name) > 0.45`, [filter.q!.trim()], `word_similarity(${place}, p.name) desc, p.id`);
}

/** Products a phrase such as "black hoodie" could mean, best first. `sure` is false when only the spelling is similar. */
export async function matchProducts(db: Db, phrase: string): Promise<{ products: Product[]; sure: boolean }> {
  const text = phrase.trim();
  const id = text.match(/^#?(\d{1,9})$/)?.[1];
  if (id) {
    const product = await findProduct(db, Number(id));
    if (product) return { products: [product], sure: true };
  }
  const exact = (await db.query<Product>(`${PRODUCT} where p.deleted_at is null and p.name_key = lower(regexp_replace($1, '[\\s\\-_.,''"!?()/]+', '', 'g')) limit 1`, [text])).rows;
  if (exact.length) return { products: exact, sure: true };
  const words = text.split(/\s+/).filter(Boolean).slice(0, 10);
  if (!words.length) return { products: [], sure: false };
  const all = (await db.query<Product>(`${PRODUCT} where p.deleted_at is null and ${words.map((_, i) => `p.name ilike $${i + 1}`).join(" and ")} order by p.updated_at desc limit 8`, words.map(like))).rows;
  if (all.length) return { products: all, sure: true };
  const similar = (await db.query<Product>(`${PRODUCT} where p.deleted_at is null and greatest(word_similarity($1, p.name), similarity($1, p.name)) > 0.4 order by greatest(word_similarity($1, p.name), similarity($1, p.name)) desc limit 5`, [text])).rows;
  return { products: similar, sure: false };
}

/* ---------- Categories ---------- */

export interface Category { id: number; name: string; parentId: number | null; products: number }

export async function listCategories(db: Db, status?: Status): Promise<Category[]> {
  return (await db.query<Category>(`
    select c.id, c.name, c.parent_id as "parentId", count(p.id)::int as products
    from categories c left join products p on (p.category_id = c.id or p.subcategory_id = c.id) and p.deleted_at is null and ($1::text is null or p.status = $1)
    group by c.id order by c.parent_id is not null, lower(c.name)`, [status ?? null])).rows;
}

export async function getCategory(db: Db, id: number): Promise<Category> {
  const category = (await listCategories(db)).find((item) => item.id === id);
  if (!category) throw new CatalogError("category_not_found", "This category does not exist.");
  return category;
}

/** The existing category with a very similar name, to catch typing mistakes. */
export async function similarCategory(db: Db, name: string): Promise<{ id: number; name: string } | null> {
  return (await db.query<{ id: number; name: string }>("select id, name from categories where parent_id is null and similarity(name, $1) >= 0.4 order by similarity(name, $1) desc limit 1", [name])).rows[0] ?? null;
}

export async function categoryId(db: Db, name: string, parentId: number | null, create = true): Promise<number | null> {
  const find = async () => (await db.query<{ id: number }>("select id from categories where parent_id is not distinct from $1 and name_key = $2", [parentId, key(name)])).rows[0]?.id ?? null;
  const found = await find();
  if (found !== null || !create) return found;
  const made = await db.query<{ id: number }>("insert into categories (name, parent_id) values ($1, $2) on conflict do nothing returning id", [name.trim(), parentId]);
  return made.rows[0]?.id ?? find();
}

export async function addCategory(db: Db, name: string, parentId: number | null): Promise<number> {
  if (await categoryId(db, name, parentId, false)) throw new CatalogError("duplicate_category", `The category "${name}" already exists.`);
  return (await categoryId(db, name, parentId))!;
}

export async function renameCategory(db: Db, id: number, name: string) {
  const category = await getCategory(db, id);
  const other = await categoryId(db, name, category.parentId, false);
  if (other !== null && other !== id) throw new CatalogError("duplicate_category", `The category "${name}" already exists.`);
  await db.query("update categories set name = $2 where id = $1", [id, name]);
}

export async function deleteCategory(db: Db, id: number) {
  const category = await getCategory(db, id);
  const children = (await listCategories(db)).filter((item) => item.parentId === id);
  if (category.products || children.length) throw new CatalogError("category_in_use", `"${category.name}" still has products or subcategories.`);
  // Products in the trash may still point here.
  await db.query("update products set subcategory_id = null, category_id = case when category_id = $1 then null else category_id end where deleted_at is not null and (category_id = $1 or subcategory_id = $1)", [id]);
  await db.query("delete from categories where id = $1", [id]);
}

/* ---------- Writing. Every change is recorded, so it can be undone. ---------- */

const COLUMNS = { name: "name", price: "price", previousPrice: "previous_price", description: "description", sizes: "sizes", colors: "colors", stock: "stock", featured: "featured", newArrival: "new_arrival", status: "status" } as const;
type Snapshot = Record<string, unknown> & { images: string[] };

async function snapshot(db: Db, id: number): Promise<Snapshot> {
  return (await db.query<{ data: Snapshot }>(`
    select to_jsonb(p) - 'name_key' || jsonb_build_object('images', coalesce((select jsonb_agg(i.id order by i.position, i.created_at) from product_images i where i.product_id = p.id and i.deleted_at is null), '[]')) as data
    from products p where p.id = $1`, [id])).rows[0]!.data;
}

async function record(db: Db, productId: number, actor: string, action: string, before: Snapshot | null, after: Snapshot): Promise<number> {
  return (await db.query<{ id: number }>("insert into product_changes (product_id, actor, action, before, after) values ($1, $2, $3, $4, $5) returning id", [productId, actor, action, before, after])).rows[0]!.id;
}

/** Turns the database's own duplicate check into a normal answer, for two people saving the same name at once. */
async function guarded<T>(db: Db, run: () => Promise<T>): Promise<T> {
  await db.query("savepoint name_check");
  try { return await run(); } catch (error) {
    await db.query("rollback to savepoint name_check");
    if ((error as { constraint?: string }).constraint === "products_name_unique") throw new CatalogError("duplicate_name", "A product with this name already exists.");
    throw error;
  }
}

/** Fails if another product already has this name. */
export async function checkName(db: Db, name: string, except?: number) {
  const same = (await db.query<{ id: number; name: string }>(`select id, name from products where deleted_at is null and id is distinct from $2
    and name_key = lower(regexp_replace($1, '[\\s\\-_.,''"!?()/]+', '', 'g'))`, [name, except ?? null])).rows[0];
  if (same) throw new CatalogError("duplicate_name", `"${same.name}" already exists.`, same.id);
}

export type NewProduct = Fields & { name: string; price: number };

export async function createProduct(db: Db, fields: NewProduct, imageIds: string[], actor: string): Promise<{ product: Product; changeId: number }> {
  const status = fields.status ?? "draft";
  if (status === "published" && !fields.category) throw new CatalogError("category_required", "A published product needs a category.");
  if (fields.subcategory && !fields.category) throw new CatalogError("subcategory_needs_category", "A subcategory needs a category.");
  if (fields.previousPrice && fields.previousPrice <= fields.price) throw new CatalogError("previous_price_too_low", "The previous price must be higher than the price.");
  const category = fields.category ? await categoryId(db, fields.category, null) : null;
  const subcategory = fields.subcategory ? await categoryId(db, fields.subcategory, category) : null;
  await checkName(db, fields.name);
  const id = await guarded(db, async () => (await db.query<{ id: number }>(`
    insert into products (name, price, previous_price, category_id, subcategory_id, description, sizes, colors, stock, featured, new_arrival, status, created_by)
    values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) returning id`,
    [fields.name, fields.price, fields.previousPrice ?? null, category, subcategory, fields.description ?? "", fields.sizes ?? [], fields.colors ?? [], fields.stock ?? null, fields.featured ?? false, fields.newArrival ?? false, status, actor])).rows[0]!.id);
  if (imageIds.length) await attachImages(db, id, imageIds);
  return { product: await getProduct(db, id), changeId: await record(db, id, actor, "create", null, await snapshot(db, id)) };
}

/** Runs a change to one product with the row locked, and records it. */
async function change(db: Db, id: number, actor: string, action: "update" | "delete", run: (product: Product) => Promise<void>) {
  await db.query("select 1 from products where id = $1 for update", [id]);
  const before = await getProduct(db, id), old = await snapshot(db, id);
  await run(before);
  await db.query("update products set updated_at = now() where id = $1", [id]);
  const changeId = await record(db, id, actor, action, old, await snapshot(db, id));
  return { before, after: action === "delete" ? before : await getProduct(db, id), changeId };
}

export const updateProduct = (db: Db, id: number, fields: Fields, actor: string) => change(db, id, actor, "update", async (product) => {
  const values: unknown[] = [id], sets: string[] = [];
  const set = (column: string, value: unknown) => { values.push(value); sets.push(`${column} = $${values.length}`); };
  const price = fields.price ?? product.price;
  const previous = fields.previousPrice === undefined ? product.previousPrice : fields.previousPrice;
  const next = { ...fields };
  if (previous !== null && previous <= price) {
    if (fields.previousPrice) throw new CatalogError("previous_price_too_low", "The previous price must be higher than the price.");
    next.previousPrice = null; // The price rose past it, so it is no longer a discount.
  }
  let category = product.category?.id ?? null;
  if (fields.category !== undefined) {
    category = await categoryId(db, fields.category, null);
    set("category_id", category);
    if (category !== product.category?.id && fields.subcategory === undefined) set("subcategory_id", null);
  }
  if (fields.subcategory !== undefined) {
    if (fields.subcategory && category === null) throw new CatalogError("subcategory_needs_category", "A subcategory needs a category.");
    set("subcategory_id", fields.subcategory ? await categoryId(db, fields.subcategory, category) : null);
  }
  if (next.status === "published" && category === null) throw new CatalogError("category_required", "A published product needs a category.");
  if (fields.name !== undefined) await checkName(db, fields.name, id);
  for (const [field, column] of Object.entries(COLUMNS)) {
    const value = next[field as keyof typeof COLUMNS];
    if (value !== undefined) set(column, value);
  }
  if (sets.length) await guarded(db, () => db.query(`update products set ${sets.join(", ")} where id = $1`, values));
});

/** Moves the product to the trash. It is erased for good 30 days later. */
export const deleteProduct = (db: Db, id: number, actor: string) => change(db, id, actor, "delete", async () => {
  await db.query("update products set deleted_at = now() where id = $1", [id]);
});

/** Puts a product back to how it was before one change, if nothing has changed since. */
export async function undoChange(db: Db, changeId: number, actor: string): Promise<{ product: Product | null; action: string }> {
  const row = (await db.query<{ product_id: number; before: Snapshot | null; action: string }>(`
    select product_id, before, action from product_changes c where id = $1 and action <> 'undo'
      and not exists (select 1 from product_changes later where later.product_id = c.product_id and later.id > c.id)`, [changeId])).rows[0];
  if (!row) throw new CatalogError("cannot_undo", "The product has changed since then, so this can no longer be undone.");
  const id = row.product_id, current = await snapshot(db, id), before = row.before;
  if (!before) await db.query("update products set deleted_at = now(), updated_at = now() where id = $1", [id]);
  else {
    try {
      await db.query("savepoint undo");
      await db.query(`update products p set name = b.name, price = b.price, previous_price = b.previous_price, category_id = b.category_id, subcategory_id = b.subcategory_id,
        description = b.description, sizes = b.sizes, colors = b.colors, stock = b.stock, featured = b.featured, new_arrival = b.new_arrival, status = b.status, deleted_at = b.deleted_at, updated_at = now()
        from jsonb_populate_record(null::products, $2) b where p.id = $1`, [id, before]);
    } catch {
      await db.query("rollback to savepoint undo");
      throw new CatalogError("cannot_undo", "Its name or category is no longer available.");
    }
    await db.query(`update product_images i set deleted_at = case when o.place is null then coalesce(i.deleted_at, now()) end, position = coalesce(o.place, i.position)
      from product_images x left join unnest($2::uuid[]) with ordinality o(id, place) on o.id = x.id where x.id = i.id and i.product_id = $1`, [id, before.images]);
  }
  await record(db, id, actor, "undo", current, await snapshot(db, id));
  return { product: await findProduct(db, id), action: row.action };
}

/* ---------- Images ---------- */

export async function addImageRecord(db: Db, image: StoredImage, telegramFileId: string | null): Promise<string> {
  return (await db.query<{ id: string }>("insert into product_images (storage_key, mime, bytes, sha256, telegram_file_id) values ($1, $2, $3, $4, $5) returning id",
    [image.key, image.mime, image.bytes, image.sha256, telegramFileId])).rows[0]!.id;
}

export async function findImages(db: Db, ids: string[]): Promise<ProductImage[]> {
  return (await db.query<ProductImage>(`select id, storage_key as "storageKey", mime, telegram_file_id as "telegramFileId" from product_images where id = any($1::uuid[]) order by array_position($1::uuid[], id)`, [ids])).rows;
}

async function attachImages(db: Db, productId: number, ids: string[]) {
  const { count, last } = (await db.query<{ count: number; last: number }>("select count(*)::int as count, coalesce(max(position), 0)::int as last from product_images where product_id = $1 and deleted_at is null", [productId])).rows[0]!;
  if (count + ids.length > MAX_IMAGES) throw new CatalogError("too_many_images", `A product can have at most ${MAX_IMAGES} photos.`);
  await db.query("update product_images i set product_id = $1, position = $3 + o.place from unnest($2::uuid[]) with ordinality o(id, place) where i.id = o.id", [productId, ids, last]);
}

export const addImages = (db: Db, productId: number, ids: string[], actor: string, replace = false) => change(db, productId, actor, "update", async () => {
  if (replace) await db.query("update product_images set deleted_at = now() where product_id = $1 and deleted_at is null", [productId]);
  await attachImages(db, productId, ids);
});

export const removeImage = (db: Db, productId: number, imageId: string, actor: string) => change(db, productId, actor, "update", async () => {
  const gone = await db.query("update product_images set deleted_at = now() where product_id = $1 and id::text = $2 and deleted_at is null", [productId, imageId]);
  if (!gone.rowCount) throw new CatalogError("not_found", "This photo does not exist.");
});

/* ---------- Statistics ---------- */

export interface Stats {
  total: number; published: number; hidden: number; drafts: number; featured: number; newArrivals: number;
  outOfStock: number; lowStock: number; units: number; stockValue: number; addedThisWeek: number; withoutPhotos: number;
}
export async function getStats(db: Db): Promise<Stats> {
  return (await db.query<Stats>(`
    select count(*)::int as total, count(*) filter (where status = 'published')::int as published, count(*) filter (where status = 'hidden')::int as hidden,
      count(*) filter (where status = 'draft')::int as drafts, count(*) filter (where featured)::int as featured, count(*) filter (where new_arrival)::int as "newArrivals",
      count(*) filter (where stock = 0)::int as "outOfStock", count(*) filter (where stock between 1 and ${LOW_STOCK})::int as "lowStock",
      coalesce(sum(stock), 0)::bigint as units, coalesce(sum(stock * price), 0) as "stockValue",
      count(*) filter (where created_at > now() - interval '7 days')::int as "addedThisWeek",
      count(*) filter (where not exists (select 1 from product_images i where i.product_id = p.id and i.deleted_at is null))::int as "withoutPhotos"
    from products p where deleted_at is null`)).rows[0]!;
}
