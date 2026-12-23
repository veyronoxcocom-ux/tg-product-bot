import assert from "node:assert/strict";
import { after, test } from "node:test";
import { type World, createWorld, jpeg, stopPostgres } from "./support/world.js";

after(stopPostgres);
const scene = (name: string, run: (world: World) => Promise<void>) => test(name, async () => { const world = await createWorld(); try { await run(world); } finally { await world.close(); } });

scene("/add asks every question in order, previews, and saves only after Publish", async (world) => {
  const me = world.person();
  assert.equal(await me.say("/add"), "Let's add a new product! What's its name?");
  assert.equal(await me.say("Black Hoodie"), "What's the price?");
  assert.equal(await me.say("1200"), "Which category?");
  assert.match(await me.say("Clothing"), /Which sizes are available\?$/);
  assert.equal(await me.say("M, L, XL"), "Send the product image.");
  assert.match(await me.send(me.photo("front")), /What's the product description\?$/);
  assert.equal(await me.say("Heavy cotton. Price of quality."), "How many items are available in stock?");
  assert.equal(await me.say("20"), "Is this product featured?");
  const preview = await me.say("yes");
  assert.match(preview, /^Here's your product preview\./);
  for (const part of ["Black Hoodie", "৳1,200", "Clothing", "M, L, XL", "Stock: 20", "Featured: Yes", "Heavy cotton. Price of quality."]) assert.ok(preview.includes(part), part);
  assert.deepEqual(me.buttons(), ["Publish", "Edit", "Cancel"]);
  assert.equal((await world.products()).length, 0, "nothing is saved before Publish");

  assert.match(await me.tap("Publish"), /Black Hoodie is published/);
  const [product] = await world.products();
  assert.deepEqual([product.id, product.name, product.price, product.category, product.sizes, product.stock, product.featured, product.status], [1001, "Black Hoodie", 1200, "Clothing", ["M", "L", "XL"], 20, true, "published"]);
  assert.ok(product.created_at && product.updated_at);
});

scene("one message can fill in several details, and only the missing ones are asked", async (world) => {
  const me = world.person();
  const first = await me.say("Add a black hoodie for 1200 taka in Clothing, sizes M, L, 20 in stock, not featured");
  assert.match(first, /Send the product image\.$/);
  assert.match(await me.say("skip"), /description\?$/);
  assert.match(await me.say("skip"), /preview/);
  assert.match(await me.say("old price 1500, colours black and grey, new arrival"), /৳1,200 \(was ৳1,500\)[\s\S]*Colours: Black, Grey[\s\S]*New arrival: Yes/);
  await me.tap("Publish");
  const [product] = await world.products();
  assert.deepEqual([product.previous_price, product.colors, product.new_arrival, product.featured], [1500, ["Black", "Grey"], true, false]);
});

scene("optional questions can be skipped, required ones cannot", async (world) => {
  const me = world.person();
  await me.say("/add");
  assert.match(await me.say("skip"), /Name can't be skipped/);
  await me.say("Mug");
  assert.match(await me.say("free"), /price as a number/);
  await me.say("250");
  await me.say("Kitchen");
  for (let i = 0; i < 4; i++) await me.tap("Skip");
  assert.match(await me.tap("Skip"), /Not set: Previous price, Subcategory, Sizes, Colours, Stock, Description, Photos/);
  await me.say("publish it");
  assert.equal((await world.products()).length, 1);
});

scene("corrections during the questions, Back, and Edit on the preview", async (world) => {
  const me = world.person();
  await me.say("add hoodie 1200 taka");
  assert.match(await me.say("change price to 1100"), /Price: ৳1,100[\s\S]*Which category\?/);
  await me.say("Clothing");
  assert.equal(await me.tap("Back"), "Which category?");
  await me.say("Winter");
  assert.match(await me.say("price 900"), /Price: ৳900[\s\S]*Which sizes/);
  for (let i = 0; i < 5; i++) await me.say("skip");
  await me.tap("Edit");
  await me.tap("Name");
  assert.match(await me.say("Night Hoodie"), /preview[\s\S]*Night Hoodie/);
  await me.tap("Publish");
  const [product] = await world.products();
  assert.deepEqual([product.name, product.price, product.category], ["Night Hoodie", 900, "Winter"]);
});

scene("cancelling keeps nothing, and can be taken back", async (world) => {
  const me = world.person();
  assert.equal(await me.say("/cancel"), "There's nothing to cancel.");
  await me.say("Add a red cap for 300 taka");
  assert.match(await me.say("/cancel"), /Red Cap was not saved/);
  assert.equal((await world.products()).length, 0);
  assert.equal(await me.tap("Bring it back"), "Which category?");
});

scene("a new product does not silently replace an unfinished one", async (world) => {
  const me = world.person();
  await me.say("Add a red cap for 300 taka");
  assert.match(await me.say("Add a blue scarf for 500 taka"), /unfinished product: Red Cap/);
  assert.match(await me.tap("Start over"), /Blue Scarf[\s\S]*Which category\?/);
});

async function addHoodie(world: World, me = world.person()) {
  await me.say("Add Black Hoodie, price 1200 taka, category Clothing, sizes M, L, stock 20, not featured");
  for (let i = 0; i < 2; i++) await me.say("skip");
  await me.tap("Publish");
  return me;
}

scene("changes in ordinary words, with undo", async (world) => {
  const me = await addHoodie(world);
  assert.match(await me.say("Change the price to 950."), /৳1,200 → ৳950/);
  assert.match(await me.say("Update the stock quantity to 15."), /20 → 15/);
  assert.match(await me.say("sold 2"), /15 → 13/);
  assert.match(await me.say("sold 50"), /only 13 in stock/);
  assert.match(await me.say("add size XL"), /M, L → M, L, XL/);
  assert.match(await me.say("remove size m"), /M, L, XL → L, XL/);
  assert.match(await me.say("we got 10 more hoodies"), /13 → 23/, "a plural still means the hoodie");
  assert.match(await me.say("hoodie te aro 2 ta stock add koro"), /23 → 25/);
  await me.say("black hoodie stock 13");
  assert.match(await me.say("old price 800"), /must be higher/);
  assert.match(await me.say("old price 1000"), /none → ৳1,000/);
  assert.match(await me.say("price 1100"), /removed the previous price/);
  assert.match(await me.say("undo"), /Undone/);
  assert.match(await me.say("price 950"), /already set/);
  const [product] = await world.products();
  assert.deepEqual([product.price, product.previous_price, product.stock, product.sizes], [950, 1000, 13, ["L", "XL"]]);
});

scene("changes and answers in Bangla", async (world) => {
  const me = world.person(4242, "bn");
  assert.match(await me.say("কালো হুডি যোগ করো, দাম ১২০০ টাকা, ক্যাটাগরি পোশাক"), /চলুন, নতুন প্রোডাক্ট যোগ করি![\s\S]*কোন কোন সাইজ আছে\?/);
  for (let i = 0; i < 3; i++) await me.say("বাদ দিন");
  assert.equal(await me.say("২০"), "এটা কি ফিচার্ড প্রোডাক্ট?");
  assert.match(await me.say("না"), /প্রোডাক্টের প্রিভিউ দেখুন/);
  assert.deepEqual(me.buttons(), ["পাবলিশ", "এডিট", "বাতিল"]);
  assert.match(await me.tap("পাবলিশ"), /পাবলিশ হয়েছে/);
  assert.match(await me.say("কালো হুডির দাম ৯৫০ করো"), /৳1,200 → ৳950/);
  assert.match(await me.say("পোশাক ক্যাটাগরির প্রোডাক্ট দেখাও"), /কালো হুডি/);
  assert.match(await me.say("কালো হুডি ডিলিট করো"), /ডিলিট করব\?/);
  assert.equal((await world.products()).length, 1);
  await me.say("হ্যাঁ");
  assert.equal((await world.products()).length, 0);
});

scene("deleting always asks first", async (world) => {
  const me = await addHoodie(world);
  assert.match(await me.say("Delete a product."), /Which product do you want to delete\?/);
  assert.match(await me.say("black hoodie"), /Delete Black Hoodie\?/);
  await me.tap("Keep it");
  assert.equal((await world.products()).length, 1);
  await me.say("delete it");
  await me.say("show all products"); // Moving on is not a yes.
  await me.say("yes");
  assert.equal((await world.products()).length, 1);
  await me.say("/delete black hoodie");
  await me.tap("Yes, delete");
  assert.equal((await world.products()).length, 0);
  await me.tap("Undo");
  assert.equal((await world.products()).length, 1);
});

scene("a delete button from an older question does nothing", async (world) => {
  const me = await addHoodie(world);
  await me.say("delete black hoodie");
  const old = world.telegram.calls.at(-1)!;
  await me.say("cancel");
  world.telegram.calls.push(old);
  assert.equal(await me.tap("Yes, delete"), "");
  assert.equal(me.toast(), "That button is out of date.");
  assert.equal((await world.products()).length, 1);
});

scene("drafts are published only after a yes", async (world) => {
  const me = world.person();
  await me.say("Add Mug, price 250 taka, category Kitchen");
  await me.say("save as draft");
  assert.equal((await world.products())[0].status, "draft");
  assert.match(await me.say("publish it"), /Publish Mug\?/);
  assert.equal((await world.products())[0].status, "draft");
  await me.tap("Yes, publish");
  assert.equal((await world.products())[0].status, "published");
  assert.match(await me.say("hide it"), /is hidden/);
  assert.match(await me.say("show hidden products"), /Mug/);
});

scene("the same name cannot be used twice, however it is written", async (world) => {
  const me = await addHoodie(world);
  assert.match(await me.say("add black-hoodie for 900 taka"), /already have a product called/);
  assert.equal(await me.say("Black Hoodie Oversized"), "Which category?");
});

scene("two people publishing the same name at once: one succeeds, the other is asked for a new name", async (world) => {
  const [a, b] = [world.person(), world.person(4343)];
  for (const person of [a, b]) { await person.say("Add Mug, price 250 taka, category Kitchen"); for (let i = 0; i < 5; i++) await person.say("skip"); }
  await Promise.all([a.tap("Publish"), b.tap("Publish")]);
  assert.equal((await world.products()).length, 1);
  assert.ok(world.telegram.calls.some((call) => /already have a product called/.test(call.text ?? "")));
});

scene("similar categories are checked, so a typing mistake does not make a new one", async (world) => {
  const me = await addHoodie(world);
  await me.say("Add a scarf for 500 taka");
  assert.match(await me.say("clothng"), /Did you mean Clothing\?/);
  assert.match(await me.say("yes"), /Which sizes/);
  await me.say("cancel");
  await me.say("edit black hoodie");
  assert.match(await me.say("change category to cloting"), /Did you mean/);
  await me.tap("Use Clothing");
  assert.equal((await world.pool.query("select 1 from categories")).rowCount, 1);
});

scene("categories can be managed by chat", async (world) => {
  const me = await addHoodie(world);
  assert.match(await me.say("/categories"), /Clothing · 1 product/);
  await me.say("add category shoes");
  await me.say("add category Sneakers under Shoes");
  assert.match(await me.say("add category Shoes"), /already exists/);
  assert.match(await me.say("rename category Shoes to Footwear"), /now called Footwear/);
  assert.match(await me.say("delete category Clothing"), /still has products/);
  await me.say("delete category Sneakers");
  await me.tap("Yes, delete");
  assert.match(await me.say("move black hoodie to Footwear"), /Clothing → Footwear/);
  assert.match(await me.say("/categories"), /Clothing · 0 products[\s\S]*Footwear · 1 product/);
});

scene("search forgives spelling, asks when several products fit, and pages long lists", async (world) => {
  const me = await addHoodie(world);
  await world.pool.query("insert into products (name, price, category_id, status, created_by) select 'Black Shirt ' || n, 100 + n, 1, 'published', 'test' from generate_series(1, 19) n");
  assert.match(await me.say("/search hodie"), /Black Hoodie/);
  assert.match(await me.say("show me the black shirt"), /Which one do you mean\?/);
  await me.say("cancel");
  assert.match(await me.say("/products"), /Products \(20\)[\s\S]*Page 1 of 3/);
  assert.match(await me.tap("Next ›"), /Page 2 of 3/);
  assert.equal(world.telegram.calls.at(-1)!.method, "editMessageText");
  assert.match(await me.say("show products under 105"), /Products \(5\)/);
  assert.match(await me.say("find unicorn"), /No products match/);
  assert.match(await me.say("/stats"), /Products: 20[\s\S]*Published: 20/);
});

scene("photos: albums, order, duplicates, replacing and removing", async (world) => {
  const me = world.person();
  const album = { media_group_id: "one" };
  // The caption is on one photo only, and the others can arrive first.
  const reply = await me.send(me.photo("a", album), me.photo("b", { ...album, caption: "Add Chrome Mug, price 700 taka, category Kitchen" }), me.photo("c", album));
  assert.match(reply, /Name: Chrome Mug/);
  assert.equal(reply.split("---").length, 1, "one answer for the whole album");
  assert.match(await me.send(me.photo("b")), /already has that photo/);
  for (let i = 0; i < 4; i++) await me.say("skip");
  await me.tap("Publish");
  const rows = async () => (await world.pool.query("select * from product_images where product_id = 1001 and deleted_at is null order by position")).rows;
  assert.equal((await rows()).length, 3);
  const stored = (await rows()).map((row) => world.s3.objects.get(`photos/${row.storage_key}`)!);
  assert.deepEqual(stored.map((item) => item.body), ["a", "b", "c"].map((label) => jpeg(label)), "original bytes of the largest size, in order");
  assert.equal(stored[0]!.type, "image/jpeg");

  await me.say("add more photos to chrome mug");
  await me.tap("Add photos");
  assert.match(await me.send(me.file(jpeg("d"))), /4 photos now/);
  await me.say("replace the photo");
  await me.send(me.photo("e"));
  assert.equal((await rows()).length, 1);
  await me.say("undo");
  assert.equal((await rows()).length, 4);
  await me.say("edit chrome mug");
  await me.tap("Photos");
  await me.tap("Remove photo 2");
  assert.equal((await rows()).length, 3);
});

scene("a photo sent on its own is never guessed at", async (world) => {
  const me = await addHoodie(world);
  assert.equal(await me.send(me.photo("x")), "Where should this photo go?");
  await me.tap("Add to Black Hoodie");
  assert.equal((await world.pool.query("select 1 from product_images where product_id = 1001")).rowCount, 1);
  await me.say("done");
  assert.match(await me.send(me.file(Buffer.from("%PDF-1.7"), "application/pdf")), /only use JPEG, PNG and WebP/);
  assert.match(await me.send(me.file(Buffer.from("<svg>"), "image/png")), /only use JPEG, PNG and WebP/, "judged by content, not by name");
  assert.match(await me.send(me.message({ voice: { file_id: "v" } })), /text and photos/);
});

scene("product text cannot break the formatting", async (world) => {
  const me = world.person();
  await me.say("/add");
  await me.say("Tom & Jerry <b>Mug");
  await me.say("250");
  await me.say("Kids & <i>Toys");
  assert.ok(world.telegram.calls.some((call) => call.text?.includes("Kids &amp; &lt;i&gt;Toys")));
});

scene("the language can be chosen, and stays", async (world) => {
  const me = world.person();
  await me.say("/language");
  assert.match(await me.tap("বাংলা"), /বাংলায় উত্তর দেব/);
  assert.match(await me.say("Add a mug for 100 taka"), /কোন ক্যাটাগরি\?/);
});

test("with an AI service, unusual wording works, and its changes are confirmed first", async () => {
  const asked: string[] = [];
  const world = await createWorld({ interpret: async (text) => { asked.push(text); return { intent: "update", fields: { price: 777 }, target: "black hoodie" }; } });
  try {
    const me = await addHoodie(world);
    assert.deepEqual(asked, [], "not used for what the rules understand");
    assert.match(await me.say("I reckon the dark warm one ought to go for triple seven"), /Change Black Hoodie like this\?[\s\S]*৳777/);
    assert.equal((await world.products())[0].price, 1200);
    await me.tap("Yes, change it");
    assert.equal((await world.products())[0].price, 777);
  } finally { await world.close(); }
});
