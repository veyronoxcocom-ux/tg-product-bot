import assert from "node:assert/strict";
import { test } from "node:test";
import { readAnswer } from "../src/bot/answers.js";
import { readPost, understand } from "../src/nlu/parse.js";
import { toNumber, toSizes } from "../src/nlu/words.js";

const CATEGORIES = ["Clothing", "Wallets", "T-Shirts", "পোশাক"];
const cases: [string, object][] = [
  // The examples from the brief.
  ["Add a black hoodie for 1200 taka.", { intent: "add", fields: { name: "Black Hoodie", price: 1200 } }],
  ["Change the price to 950.", { intent: "update", fields: { price: 950 } }],
  ["Show products in the clothing category.", { intent: "list", filter: { category: "Clothing" } }],
  ["Update the stock quantity to 15.", { intent: "update", fields: { stock: 15 } }],
  ["Delete a product.", { intent: "delete" }],
  // Several details at once.
  ["Add a black hoodie for 1200 taka in clothing, sizes M, L, XL, 20 in stock, featured", { intent: "add", fields: { name: "Black Hoodie", price: 1200, category: "Clothing", sizes: ["M", "L", "XL"], stock: 20, featured: true } }],
  ["add New Balance 550 shoes price 4500 old price 5000 sizes 38-42 colours white, grey", { intent: "add", fields: { name: "New Balance 550 shoes", price: 4500, previousPrice: 5000, sizes: ["38", "39", "40", "41", "42"], colors: ["White", "Grey"] } }],
  ["add a wool scarf for 500 taka in Winter Wear", { intent: "add", fields: { name: "Wool Scarf", price: 500, category: "Winter Wear" } }],
  ["add a wool scarf for 500 taka in black", { intent: "add", fields: { name: "Wool Scarf", price: 500, colors: ["Black"] } }],
  ["add product", { intent: "add", fields: {} }],
  // Existing products.
  ["change the price of black hoodie to 950", { intent: "update", fields: { price: 950 }, target: "black hoodie" }],
  ["rename black hoodie to Midnight Hoodie", { intent: "update", fields: { name: "Midnight Hoodie" }, target: "black hoodie" }],
  ["rename it to Midnight Hoodie", { intent: "update", fields: { name: "Midnight Hoodie" } }],
  ["move black hoodie to Winter category", { intent: "update", fields: { category: "Winter" }, target: "black hoodie" }],
  ["add size XXL to the black hoodie", { intent: "update", fields: { sizes: ["XXL"] }, addTo: ["sizes"], target: "black hoodie" }],
  ["remove size M from black hoodie", { intent: "update", fields: { sizes: ["M"] }, removeFrom: ["sizes"], target: "black hoodie" }],
  ["black hoodie sold 3", { intent: "update", fields: {}, stockChange: -3, target: "black hoodie" }],
  ["add 5 more to stock", { intent: "update", fields: {}, stockChange: 5 }],
  ["remove black hoodie from featured", { intent: "update", fields: { featured: false }, target: "black hoodie" }],
  ["remove the old price", { intent: "update", fields: { previousPrice: null } }],
  ["replace the photo", { intent: "update", fields: {}, photos: true }],
  ["delete the black hoodie", { intent: "delete", target: "black hoodie" }],
  ["hide black hoodie", { intent: "hide", target: "black hoodie" }],
  ["publish #1001", { intent: "publish", target: "#1001" }],
  ["is the black hoodie available?", { intent: "open", target: "black hoodie" }],
  // Looking for products.
  ["show featured hoodies under 1000", { intent: "list", filter: { q: "hoodies", featured: true, maxPrice: 1000 } }],
  ["show products between 500 and 1000", { intent: "list", filter: { minPrice: 500, maxPrice: 1000 } }],
  ["which products are out of stock?", { intent: "list", filter: { stock: "out" } }],
  ["how many products do i have", { intent: "stats" }],
  // Categories.
  ["add category Shoes", { intent: "categoryAdd", name: "Shoes" }],
  ["create a category called Sneakers under Shoes", { intent: "categoryAdd", name: "Sneakers", parent: "Shoes" }],
  ["rename category Shoes to Footwear", { intent: "categoryRename", from: "Shoes", to: "Footwear" }],
  ["delete category Shoes", { intent: "categoryDelete", name: "Shoes" }],
  // Bangla.
  ["কালো হুডি যোগ করো, দাম ১২০০ টাকা, সাইজ M, L, স্টক ২০", { intent: "add", fields: { name: "কালো হুডি", price: 1200, sizes: ["M", "L"], stock: 20 } }],
  ["দাম ৯৫০ করো", { intent: "update", fields: { price: 950 } }],
  ["স্টক ১৫ করো", { intent: "update", fields: { stock: 15 } }],
  ["পোশাক ক্যাটাগরির প্রোডাক্ট দেখাও", { intent: "list", filter: { category: "পোশাক" } }],
  ["কালো হুডি ডিলিট করো", { intent: "delete", target: "কালো হুডি" }],
  ["একটা প্রোডাক্ট ডিলিট করো", { intent: "delete" }],
  ["হ্যাঁ", { intent: "yes" }], ["না", { intent: "no" }], ["বাতিল", { intent: "cancel" }], ["বাদ দিন", { intent: "skip" }],
  // Bangla in Latin letters.
  ["black hoodie er dam 950 koro", { intent: "update", fields: { price: 950 }, target: "black hoodie" }],
  ["ekta black hoodie add koro 1200 taka, stock 20", { intent: "add", fields: { name: "Black Hoodie", price: 1200, stock: 20 } }],
  ["black hoodie 3 ta bikri hoyeche", { intent: "update", fields: {}, stockChange: -3, target: "black hoodie" }],
  ["500 takar niche product dekhao", { intent: "list", filter: { maxPrice: 500 } }],
  ["black hoodie delete koro", { intent: "delete", target: "black hoodie" }],
  // Phrases people really type.
  ["স্টক আপডেট করে ১৫ করো", { intent: "update", fields: { stock: 15 } }],
  ["আমার কয়টা প্রোডাক্ট আছে?", { intent: "stats" }],
  ["notun product add korbo", { intent: "add", fields: {} }],
  ["price ta 950 koro", { intent: "update", fields: { price: 950 } }],
  ["hoodie er stock koto ache", { intent: "open", target: "hoodie" }],
  ["hoodie ta featured koro", { intent: "update", fields: { featured: true }, target: "hoodie" }],
  ["category change kore Winter koro", { intent: "update", fields: { category: "Winter" } }],
  ["hoodie price 1000 theke 900 koro", { intent: "update", fields: { price: 900 }, target: "hoodie" }],
  ["we got 10 more hoodies", { intent: "update", fields: {}, stockChange: 10, target: "hoodies" }],
  ["what's in the clothing category?", { intent: "list", filter: { category: "Clothing" } }],
  ["remove the hoodie's old price", { intent: "update", fields: { previousPrice: null }, target: "hoodie" }],
  ["could you make the hoodie 1100 taka", { intent: "update", fields: { price: 1100 }, target: "hoodie" }],
  // Not about products.
  ["what's the weather like today", { intent: "unknown", fields: {}, text: "what's the weather like today" }],
];
for (const [message, expected] of cases) test(`understands: ${message}`, () => {
  const { language: _, ...command } = understand(message, CATEGORIES);
  const plain = JSON.parse(JSON.stringify(command));
  if (plain.intent === "unknown") delete plain.text;
  const wanted = { ...expected } as Record<string, unknown>;
  if (wanted.intent === "unknown") delete wanted.text;
  assert.deepEqual(plain, wanted);
});

test("a price before a discount becomes the previous price", () => {
  for (const text of ["800 taka but discount 700taka", "৮০০ টাকা, ডিসকাউন্ট ৭০০ টাকা"]) {
    const command = understand(text);
    assert.deepEqual("fields" in command && command.fields, { price: 700, previousPrice: 800 }, text);
  }
});

test("a pasted post keeps its text word for word as the description", () => {
  const fields = readPost("add new product\n\nChrome Glasses\n\nBlack frames with metallic detailing.\n\n- Frame Colour: Glossy Black\nCategory: Eyewear\n800 taka but discount 700taka\n\nSmall details. Strong identity.");
  assert.deepEqual(fields, { name: "Chrome Glasses", category: "Eyewear", price: 700, previousPrice: 800, description: "Black frames with metallic detailing.\n\n- Frame Colour: Glossy Black\n\nSmall details. Strong identity." });
});

test("numbers and sizes", () => {
  assert.equal(toNumber("1,200"), 1200);
  assert.equal(toNumber("1.5k"), 1500);
  assert.deepEqual(toSizes("m l xl"), ["M", "L", "XL"]);
  assert.deepEqual(toSizes("S to XL"), ["S", "M", "L", "XL"]);
  assert.deepEqual(toSizes("28-34"), ["28", "30", "32", "34"]);
  assert.deepEqual(toSizes("Free size"), ["Free size"]);
});

test("answers are read in the light of the question", () => {
  const read = (field: Parameters<typeof readAnswer>[0], text: string) => readAnswer(field, text, CATEGORIES);
  assert.deepEqual(read("price", "১২০০"), { price: 1200 });
  assert.deepEqual(read("price", "1200, stock 5"), { price: 1200, stock: 5 });
  assert.equal(read("price", "not sure"), null);
  assert.deepEqual(read("stock", "about 10 pcs"), { stock: 10 });
  assert.deepEqual(read("category", "clothing"), { category: "Clothing" });
  assert.equal(read("sizes", "what do you think?"), null);
  assert.deepEqual(read("name", "Set of 3 Mugs"), { name: "Set of 3 Mugs" });
  assert.deepEqual(read("name", "its name is Night Cap"), { name: "Night Cap" });
  assert.deepEqual(read("featured", "না"), { featured: false });
  assert.deepEqual(read("description", "Show your style. Price of quality."), { description: "Show your style. Price of quality." });
});
