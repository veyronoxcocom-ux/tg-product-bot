import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { READ_KEY, type World, createWorld, jpeg, stopPostgres } from "./support/world.js";

let world: World;
before(async () => { world = await createWorld({ env: { API_ALLOWED_ORIGINS: "https://shop.example" } }); });
after(async () => { await world.close(); await stopPostgres(); });
const hoodie = { name: "Black Hoodie", price: 1200, previousPrice: 1500, category: "Clothing", subcategory: "Hoodies", description: "Warm", sizes: ["M", "L", "m"], colors: ["Black"], stock: 4, featured: true, newArrival: true, status: "published" };

test("every address needs a key, and the read key cannot change anything", async () => {
  assert.equal((await world.request("GET", "/v1/products", { key: "" })).status, 401);
  assert.equal((await world.request("GET", "/v1/products", { key: "nope" })).body.error.code, "unauthorized");
  for (const [method, path] of [["POST", "/v1/products"], ["PATCH", "/v1/products/1001"], ["DELETE", "/v1/products/1001"]] as const) assert.equal((await world.request(method, path, { key: READ_KEY, body: {} })).status, 403, method);
  assert.equal((await world.request("GET", "/v1/products", { key: READ_KEY })).status, 200);
});

test("create, read, update and delete a product", async () => {
  const created = await world.request("POST", "/v1/products", { body: hoodie });
  assert.equal(created.status, 201);
  assert.equal(created.headers.location, "/v1/products/1001");
  const { createdAt, updatedAt, category, subcategory, ...rest } = created.body.data;
  assert.deepEqual(rest, { id: 1001, name: "Black Hoodie", price: 1200, previousPrice: 1500, currency: "BDT", description: "Warm", images: [], sizes: ["M", "L"], colors: ["Black"], stock: 4, inStock: true, featured: true, newArrival: true, status: "published" });
  assert.deepEqual([category.name, subcategory.name], ["Clothing", "Hoodies"]);
  assert.ok(Date.parse(createdAt) && Date.parse(updatedAt));

  const changed = await world.request("PATCH", "/v1/products/1001", { body: { price: 950, stock: 0 } });
  assert.deepEqual([changed.body.data.price, changed.body.data.inStock, changed.body.data.name], [950, false, "Black Hoodie"]);
  assert.equal((await world.request("GET", "/v1/products/1001", { key: READ_KEY })).body.data.price, 950);

  assert.equal((await world.request("DELETE", "/v1/products/1001")).status, 204);
  assert.equal((await world.request("GET", "/v1/products/1001")).status, 404);
  assert.equal((await world.request("DELETE", "/v1/products/1001")).status, 404);
});

test("wrong input is refused with an explanation", async () => {
  const invalid = await world.request("POST", "/v1/products", { body: { name: "", price: -5, surprise: true } });
  assert.equal(invalid.status, 400);
  assert.deepEqual(new Set(invalid.body.error.details.map((item: { field?: string }) => item.field)), new Set(["name", "price", undefined]));
  assert.equal((await world.request("POST", "/v1/products", { body: "{oops" })).status, 400);
  assert.equal((await world.request("POST", "/v1/products", { body: { name: "Tee", price: 500, previousPrice: 400 } })).body.error.code, "previous_price_too_low");
  assert.equal((await world.request("POST", "/v1/products", { body: { name: "Tee", price: 500, status: "published" } })).body.error.code, "category_required");
  assert.equal((await world.request("GET", "/v1/products/abc")).status, 400);
  assert.equal((await world.request("GET", "/v1/products?limit=1000")).status, 400);
  assert.equal((await world.request("GET", "/v1/nothing")).status, 404);
  assert.equal((await world.pool.query("select 1 from categories where name = 'Tee'")).rowCount, 0);
  await world.request("POST", "/v1/products", { body: { name: "Tee", price: 500 } });
  const again = await world.request("POST", "/v1/products", { body: { name: "t e e", price: 500 } });
  assert.deepEqual([again.status, again.body.error.code], [409, "duplicate_name"]);
});

test("filters, search, sorting and pages; the read key never sees drafts", async () => {
  for (let n = 1; n <= 5; n++) await world.request("POST", "/v1/products", { body: { name: `Cap ${n}`, price: n * 100, category: "Hats", status: n === 5 ? "draft" : "published", stock: n } });
  const page = (await world.request("GET", "/v1/products?category=hats&sort=price_desc&limit=2&page=2", { key: READ_KEY })).body;
  assert.deepEqual(page.data.map((item: { name: string }) => item.name), ["Cap 2", "Cap 1"]);
  assert.deepEqual(page.pagination, { page: 2, limit: 2, total: 4, pages: 2 });
  assert.equal(page.data[0].status, undefined);
  assert.equal((await world.request("GET", "/v1/products?category=hats")).body.pagination.total, 5);
  assert.equal((await world.request("GET", "/v1/products?category=hats&status=draft", { key: READ_KEY })).body.pagination.total, 4);
  assert.equal((await world.request("GET", "/v1/products?category=hats&minPrice=200&maxPrice=300")).body.pagination.total, 2);
  assert.equal((await world.request("GET", "/v1/products/search?q=cap%203", { key: READ_KEY })).body.data[0].name, "Cap 3");
  assert.equal((await world.request("GET", "/v1/products/search")).status, 400);
  assert.equal((await world.request("GET", "/v1/products/search?q=%25", { key: READ_KEY })).body.pagination.total, 0, "% is an ordinary character");
  const draft = (await world.request("GET", "/v1/products?status=draft&q=cap")).body.data[0];
  assert.equal((await world.request("GET", `/v1/products/${draft.id}`, { key: READ_KEY })).status, 404);
});

test("categories", async () => {
  await world.request("POST", "/v1/products", { body: { ...hoodie, name: "Grey Hoodie" } });
  const all = (await world.request("GET", "/v1/categories", { key: READ_KEY })).body.data;
  assert.deepEqual(all.map((item: { name: string; products: number }) => [item.name, item.products]), [["Clothing", 1], ["Hats", 4]]);
  assert.equal(all[0].subcategories[0].name, "Hoodies");
});

test("photos can be uploaded and removed", async () => {
  const { id } = (await world.request("POST", "/v1/products", { body: { name: "Poster", price: 90 } })).body.data;
  const added = await world.request("POST", `/v1/products/${id}/images`, { body: jpeg("x"), type: "image/jpeg" });
  assert.equal(added.status, 201);
  const [image] = added.body.data.images;
  assert.ok(image.url.startsWith("https://images.test/photos/products/"));
  assert.deepEqual(world.s3.objects.get(image.url.replace("https://images.test/", ""))!.body, jpeg("x"));
  assert.equal((await world.request("POST", `/v1/products/${id}/images`, { body: Buffer.from("not a photo"), type: "image/png" })).status, 415);
  assert.equal((await world.request("POST", `/v1/products/${id}/images`, { body: { a: 1 } })).status, 415);
  assert.equal((await world.request("DELETE", `/v1/products/${id}/images/${image.id}`)).status, 204);
  assert.equal((await world.request("DELETE", `/v1/products/${id}/images/${image.id}`)).status, 404);
});

test("only the listed websites are allowed by CORS", async () => {
  const origin = async (value: string) => (await world.api.inject({ method: "GET", url: "/v1/products", headers: { origin: value, "x-api-key": READ_KEY } })).headers["access-control-allow-origin"];
  assert.equal(await origin("https://shop.example"), "https://shop.example");
  assert.equal(await origin("https://other.example"), undefined);
});

test("internal errors say nothing about the inside", async () => {
  const query = world.pool.query;
  world.pool.query = (() => Promise.reject(new Error("password authentication failed for secret-user"))) as never;
  const response = await world.request("GET", "/v1/products");
  world.pool.query = query;
  assert.equal(response.status, 500);
  assert.ok(!JSON.stringify(response.body).includes("secret-user"));
});

test("too many requests are slowed down", async () => {
  const codes = await Promise.all(Array.from({ length: 260 }, () => world.request("GET", "/v1/categories").then((response) => response.status)));
  assert.ok(codes.includes(429));
});
