# REST API

Base address: `https://YOUR-SERVICE.onrender.com/v1`. Everything is JSON in UTF-8.

## Keys

Send a key with every request: `Authorization: Bearer YOUR_KEY` (or `X-API-Key: YOUR_KEY`).

| Key | Can do | Sees |
|---|---|---|
| `API_READ_KEY` | Read | Published products only |
| `API_ADMIN_KEY` | Read, create, change, delete | Everything, including `status` |

Never put the admin key in a website or app. The read key can be visible in a browser, because it only gives what the shop shows anyway. To call the API from a browser, list the site in `API_ALLOWED_ORIGINS`.

Limit: 240 requests a minute per address. After that you get `429`; the `retry-after` header says how long to wait.

## A product

```json
{
  "id": 1001,
  "name": "Black Hoodie",
  "price": 950,
  "previousPrice": 1200,
  "currency": "BDT",
  "category": { "id": 1, "name": "Clothing" },
  "subcategory": null,
  "description": "Heavy cotton.",
  "images": [{ "id": "5f0c…", "url": "https://…/products/2026/….jpg", "type": "image/jpeg" }],
  "sizes": ["M", "L", "XL"],
  "colors": ["Black"],
  "stock": 15,
  "inStock": true,
  "featured": true,
  "newArrival": false,
  "status": "published",
  "createdAt": "2026-12-23T08:00:00.000Z",
  "updatedAt": "2026-12-23T09:30:00.000Z"
}
```

`stock: null` means the stock is not counted; `inStock` is then `true`. `status` is `draft`, `published` or `hidden`, and only the admin key sees it.

## Reading

### `GET /products`

| Parameter | |
|---|---|
| `q` | Words to look for in the name, category, colours and description. Finds similar spelling when nothing fits |
| `category`, `subcategory` | Name |
| `minPrice`, `maxPrice` | |
| `stock` | `in`, `out` or `low` (1 to 5) |
| `featured`, `newArrival` | `true` or `false` |
| `status` | Admin key only |
| `sort` | `newest` (default), `oldest`, `price_asc`, `price_desc`, `name` |
| `page`, `limit` | From 1. Up to 100 a page, 20 if left out |

```bash
curl -H "Authorization: Bearer $API_READ_KEY" "$BASE/products?category=Clothing&sort=price_asc&limit=12"
```

```json
{ "data": [ … ], "pagination": { "page": 1, "limit": 12, "total": 40, "pages": 4 } }
```

### `GET /products/search?q=hoodie`
The same, with `q` required.

### `GET /products/:id`
`{ "data": { … } }`

### `GET /categories`
Main categories with their subcategories and number of products. The read key only gets those with published products.

```json
{ "data": [{ "id": 1, "name": "Clothing", "products": 12, "subcategories": [{ "id": 4, "name": "Hoodies", "products": 5 }] }] }
```

## Changing (admin key)

### `POST /products` → `201`
`name` and `price` are required. The status is `draft` unless you say otherwise. A category that does not exist yet is created.

```bash
curl -X POST "$BASE/products" -H "Authorization: Bearer $API_ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"name":"Black Hoodie","price":950,"previousPrice":1200,"category":"Clothing","sizes":["M","L"],"stock":15,"status":"published"}'
```

| Field | Limits |
|---|---|
| `name` | Up to 120 characters, unique |
| `price` | Above 0 |
| `previousPrice` | Higher than `price`, or `null` |
| `category`, `subcategory` | Names, up to 60 characters. A published product needs a category |
| `description` | Up to 3,000 characters |
| `sizes`, `colors` | Lists of up to 30 |
| `stock` | Whole number, or `null` |
| `featured`, `newArrival` | `true` or `false` |

### `PATCH /products/:id` → `200`
Send only what changes.

### `DELETE /products/:id` → `204`
Moves the product to the trash, which is emptied after 30 days. The API does not ask for confirmation, so your own program should.

### `POST /products/:id/images` → `201`
The image itself is the body: JPEG, PNG or WebP, up to 15 MB, 10 per product.

```bash
curl -X POST "$BASE/products/1001/images" -H "Authorization: Bearer $API_ADMIN_KEY" -H "Content-Type: image/jpeg" --data-binary @hoodie.jpg
```

### `DELETE /products/:id/images/:imageId` → `204`

## Errors

```json
{ "error": { "code": "invalid_request", "message": "Some values are not valid.", "details": [{ "field": "price", "message": "Too small: expected number to be >0" }] } }
```

| Status | `code` |
|---|---|
| 400 | `invalid_request` |
| 401 / 403 | `unauthorized` (no valid key) / `forbidden` (read key used for a change) |
| 404 | `not_found` |
| 409 | `duplicate_name` (with the `productId` of the existing one) |
| 413 / 415 | `image_size` / `image_type` |
| 422 | `category_required`, `previous_price_too_low`, `subcategory_needs_category`, `too_many_images` |
| 429 | `too_many_requests` |
| 500 | `server_error`, with a `requestId` to look up in the log |

`GET /health` (no key, no `/v1`) answers `{"status":"ok"}`, or `503` when the database cannot be reached.
