# Collections

Field reference for the five collections of `@xtr-dev/payload-ecommerce`. Setup is in [Getting started](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/getting-started.md).

Field names are what you use in the Local API, REST and generated types. "Set by the plugin" means a value you pass is replaced or ignored.

## Product fields

| Field | Type | Notes |
| --- | --- | --- |
| `title` | text, required | |
| `slug` | text, unique | Generated from `title` when empty. See [Slugs](#slugs) |
| `description` | rich text | |
| `descriptionText` | text, hidden in the admin panel | Set by the plugin on every save: the text of `description` without its rich text structure, on one line. `getProducts({ search })` searches it. See [The plain-text copy of the description](#the-plain-text-copy-of-the-description) |
| `price` | number, required, min 0 | |
| `compareAtPrice` | number, min 0 | A former price to show next to `price`. A value lower than `price` is not saved: a new product gets no `compareAtPrice` and an existing one keeps the value it had |
| `sku`, `barcode` | text | |
| `inventory.trackQuantity` | checkbox, default `false` | Makes `inventory.quantity` the stock of the product and of every variant without a number of its own. A variant's own `inventory` number counts whether this is on or off |
| `inventory.quantity` | number, min 0 | Units in stock |
| `inventory.lowStockThreshold` | number, min 0 | For your own use. The plugin sends no low-stock alerts |
| `images` | relationship to `mediaCollection`, many | |
| `categories` | relationship to categories, many | |
| `variants[]` | array | One row per variant |
| `variants[].name` | text, required | Identifies the variant on cart and order lines, matched exactly |
| `variants[].sku` | text | |
| `variants[].price` | number, min 0 | Replaces the product's price for this variant. Leave empty to use the product's price; `0` is a real price |
| `variants[].inventory` | number, min 0 | Own stock number of the variant. When filled in, orders for the variant are checked against it and take from it, also when `inventory.trackQuantity` is off, and `0` means sold out. Leave empty to follow the product: `inventory.quantity` when `trackQuantity` is on, no limit otherwise. See [Stock](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/stock.md) |
| `status` | `draft` \| `active` \| `archived`, default `draft` | Visitors read `active` products only |

No field is localized. Add `localized: true` to the fields you need through a collection extender.

### The plain-text copy of the description

A rich text value is stored as JSON, and the databases do not search JSON alike: SQLite also matches the names of its nodes, such as `paragraph`, MongoDB matches nothing in it, and Postgres refuses to compare it with text.

The products collection keeps the text of `description` in a second field, `descriptionText`, and `getProducts({ search })` searches that field.

- Every save of a product writes it: a create, an update, a draft save, and an update that leaves `description` out. A value you send for it is replaced.
- The text is the text nodes of the description in reading order. Paragraphs, headings, list items, table cells and line breaks are separated by one space. A link gives its text and not its URL. Uploads, relationships and blocks give nothing, also when a block has rich text of its own.
- A product without a description has `''`. A product that was last saved before the field existed has no value, and is not found by its description until it is saved again or [`backfillProductDescriptionText`](helpers.md#filling-descriptiontext-for-existing-products) has run.
- The field is in what REST, GraphQL and the Local API return for a product, and you can use it in a `where` of your own. It is not in the cart and order results of the helpers.
- With `disabled: true` the hook that writes it does not run.

If you change `description` in a collection extender:

- `localized: true` on `description` makes `descriptionText` localized as well. Every locale gets the text of its own description, and a search looks in the locale of its request.
- Another field type works when its value is a Lexical document, a Slate value or a string (`textarea`, `text`). Any other value gives `''`.
- Without a `description` field, `descriptionText` stays empty and the search covers the title, the SKU and the fields of the [`productSearchFields` option](helpers.md#searching-more-product-fields). The same goes for a collection from which you removed `descriptionText`.
- Only a top-level `description` is read. One that you moved into a group or a tab is not followed.

## Category fields

| Field | Type | Notes |
| --- | --- | --- |
| `name` | text, required | |
| `slug` | text, unique | Generated from `name` when empty |
| `description` | textarea | |
| `parent` | relationship to categories | Stored only. Building a tree or breadcrumb from it is up to you |

## Cart fields

| Field | Type | Notes |
| --- | --- | --- |
| `user` | relationship to `userCollection` | The signed-in owner |
| `sessionId` | text, indexed | The guest session |
| `items[].product` | relationship to products, required | |
| `items[].variant` | text | Exactly the `name` of one of the product's variants. Empty for a product without variants, and for any product with the option `allowLinesWithoutVariant: true`. See [Lines that are refused](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/order-rejections.md#lines-that-are-refused) |
| `items[].quantity` | number, required, min 1 | A whole number. With the `allowFractionalQuantities` option: a number above 0 with at most six decimals. See [Quantities](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/quantities.md) |
| `items[].title` | text, read-only in the admin panel | The product's title, set by the plugin on every save of the cart while the product is `active` and kept once it is not. A value in a write is replaced. The cart helpers show it for a line whose product is no longer for sale |
| `subtotal` | number | Set by the plugin on every save that includes `items` |
| `expiresAt` | date | 30 days after the last change. See [Cart expiry and cleanup](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#cart-expiry-and-cleanup) |
| `checkoutClaimedAt` | date, hidden in the admin panel | Set by `createOrderFromCart` while it makes an order from the cart, and to the moment of the order afterwards. Nobody can write it through REST, GraphQL or the admin panel. See [Double submits and a failed cart update](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#double-submits-and-a-failed-cart-update) |

A cart holds one line per product and variant combination, so two variants of one product are two lines. Cart lines have no price. The subtotal is computed from the current product prices each time the cart is saved, so a price change shows in the cart at its next change and in the order when it is created.

## Order fields

| Field | Type | Notes |
| --- | --- | --- |
| `orderNumber` | text, unique | Generated when empty: `ORD-<timestamp>-<6 random digits>`. See [Order numbers](#order-numbers) |
| `accessToken` | text | Set by the plugin. See [Guest checkout and order links](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/checkout.md#guest-checkout-and-order-links) |
| `user` | relationship to `userCollection` | Empty for a guest order |
| `customerEmail` | email | Where to reach the customer of a guest order |
| `items[].product` | relationship to products, required | |
| `items[].variant` | text | |
| `items[].quantity` | number, required, min 1 | The same rule as a cart line's quantity |
| `items[].price` | number, required, min 0 | Unit price at the time of the order |
| `items[].total` | number, required, min 0 | |
| `subtotal` | number, required, min 0 | Sum of the line totals |
| `discount` | number, min 0, default 0 | Set by the plugin when the order has a coupon |
| `tax` | number, min 0, default 0 | Set by the plugin when `calculateTax` is configured |
| `shipping` | number, min 0, default 0 | Set to 0 by a free shipping coupon |
| `total` | number | Set by the plugin: `subtotal − discount + tax + shipping`, never negative. On update it is computed again only when one of the amounts differs from the stored order |
| `status` | `pending` \| `processing` \| `shipped` \| `delivered` \| `cancelled` \| `refunded`, default `pending` | `cancelled` and `refunded` release stock and coupon use |
| `paymentStatus` | `pending` \| `paid` \| `partially_paid` \| `failed` \| `refunded`, default `pending` | Yours to set, or set by the [`./billing` entry](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/billing.md). See [Connecting payments](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/payments.md) |
| `amountPaid` | number, default 0 | Set by the plugin, in cents: what was paid for the order, refunds not subtracted. See [The payment ledger](#the-payment-ledger) |
| `amountRefunded` | number, default 0 | Set by the plugin, in cents: what was refunded of `amountPaid` |
| `amountDue` | number, indexed | Set by the plugin on every save: `total − amountPaid + amountRefunded`. Negative when more was paid than the total |
| `paymentMethod`, `paymentId` | text | Yours to set |
| `shippingAddress` | group | `firstName`, `lastName`, `address1`, `city` and `country` are required. `address2`, `state`, `postalCode` and `phone` are optional. All are free text; `country` has no fixed format |
| `billingAddress` | group | The same fields, none required |
| `notes` | textarea | |
| `coupon` | relationship to coupons | Applied when the order is created. See [Coupons](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/coupons.md) |
| `inventoryReduced`, `couponUsageCounted` | checkbox | Set by the plugin: what the order still holds |
| `trackingNumber`, `trackingUrl` | text | |

A direct create of an order (`payload.create`, REST, GraphQL, the admin panel) trusts the caller with `items[].price`, `items[].total`, `subtotal`, `shipping`, a manual `discount` and, without the `calculateTax` option, `tax`. Each line needs `product`, `quantity`, `price` and `total`, and the order needs `subtotal`.

The plugin checks the variant names, refuses a line without a variant for a product that has variants, checks the stock, applies a `coupon`, takes the stock, and sets `total`, `orderNumber` and `accessToken` itself.

### The payment ledger

`amountPaid`, `amountRefunded` and `amountDue` record what an order was paid and what went back. Writes through REST, GraphQL, the admin panel and the Local API with `overrideAccess: false` leave them out. Your server code (the Local API with full access) can write `amountPaid` and `amountRefunded`. The plugin computes `amountDue` from them on every save, also when a write gives it.

Who sets the amounts:

- With the [`./billing` entry](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/billing.md#what-a-payment-does-to-its-order), the entry sums the order's billing payments and refunds after every change of one of them.
- Without it, they follow `paymentStatus` when a write changes it, and when the order has nothing recorded yet: `paid` sets `amountPaid` to the `total`, `refunded` sets both amounts to the `total`, and `pending` and `failed` set both to 0. A write that gives the amounts keeps them. For `partially_paid`, write `amountPaid` yourself in the same update.

`amountDue` is a stored field, not one computed when the order is read, so you can query and sort on it on every database: `where: { amountDue: { greater_than: 0 } }`. A refunded order has its `total` as `amountDue` again, so filter on `paymentStatus` as well.

### Order numbers

An order created without an `orderNumber` gets `ORD-`, the time in milliseconds and six random digits, for example `ORD-1797001548698-790412`. The field has a unique index, and three things keep two orders from being given the same number:

- One server never generates the same number twice, also for orders it creates in the same millisecond.
- Before an order is written, the plugin looks for a stored order with the generated number and generates another when it finds one.
- Two servers can still generate the same number at the same moment, each before the other's order is stored: both have to write an order in the same millisecond and draw the same six digits, one chance in a million for such a pair.

  The unique index refuses the second write with a Payload `ValidationError` on `orderNumber` (on SQLite with a Payload release that does not translate it, with the database's `UNIQUE constraint failed` error). `createOrderFromCart` then writes its order again with a new number, up to five times in all, so the customer's checkout does not fail for it.

  A direct create (`payload.create`, REST, GraphQL, the admin panel) gets the error, because the plugin's part in a direct create is a hook and a hook cannot repeat the write it belongs to. Nothing was stored and no stock was taken, so repeat the call.

Two cases are left to your code:

- Inside a transaction of your own (`getEcommerce(payload, { req })`), `createOrderFromCart` does not repeat the write. Payload ends that transaction when the write fails, so the error is thrown and your code repeats its unit of work.
- On MongoDB with a replica set the third case does not show as a `ValidationError`. MongoDB aborts the transaction of the second order with its transient [write conflict](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md#mongodb-write-conflicts), the same error two simultaneous orders for one product can get. `createOrderFromCart` writes the order again for it as well, so only a direct create sees this error: repeat that call.

An `orderNumber` you pass yourself is stored as given, and one that another order has is refused by the unique index.

### Row ids of lines

The rows of `items` have an `id`, as the rows of every Payload array field do. When an order or a cart is saved with rows copied from another document, the plugin removes the ids that are not the saved document's own, and Payload gives those rows new ids. Lines read from one order can therefore be passed to `payload.create` as they are, and the lines of a guest cart can be added to a customer's cart with their ids. A document's own rows keep their ids on update.

## Coupon fields

| Field | Type | Notes |
| --- | --- | --- |
| `code` | text, required, unique | Stored trimmed and in upper case. Customers can enter it in any case |
| `description` | textarea | Internal |
| `type` | `percentage` \| `fixed` \| `freeShipping`, default `percentage` | |
| `value` | number, min 0 | The percentage (10 for 10%) or the fixed amount. A percentage above 100 is refused. Not used for free shipping |
| `maxDiscount` | number, min 0 | Cap on a percentage discount |
| `minPurchase` | number, min 0 | Minimum order subtotal |
| `usageLimit` | number, min 0 | Total uses. 0 or empty means no limit |
| `usageCount` | number | Set by the plugin: orders that currently use the coupon. A value sent through REST, GraphQL or the admin panel is ignored, on create and on update; the Local API writes it |
| `customerLimit` | number, min 0 | Uses per customer. 0 or empty means no limit |
| `validFrom`, `validUntil` | date | Saving fails with a `ValidationError` on `validUntil` (HTTP 400) when `validFrom` is after `validUntil` |
| `status` | `active` \| `inactive` \| `expired`, default `active` | Set to `expired` when an active coupon is saved after its `validUntil` |
| `appliesToProducts` | relationship to products, many | Empty means all products |
| `appliesToCategories` | relationship to categories, many | Empty means all categories |

When an order is created with a coupon, the orders collection checks the coupon in this order and rejects the order at the first check that fails:

1. its status is `active`, and now is within `validFrom` and `validUntil`;
2. `usageCount` is below `usageLimit`;
3. the customer's earlier orders with this coupon are below `customerLimit`. Cancelled and refunded orders do not count, and an order without a `user` cannot use a coupon that has a `customerLimit`;
4. `subtotal` is at least `minPurchase`;
5. when `appliesToProducts` is set, at least one order line is for one of those products;
6. when `appliesToCategories` is set, at least one line's product is in one of those categories.

Otherwise the plugin sets the order's `discount` to the percentage of the subtotal, capped by `maxDiscount`, or to the fixed amount, and never to more than the subtotal. A `freeShipping` coupon sets `shipping` to 0.

A coupon with `appliesToProducts` needs at least one order line for one of those products. A coupon with `appliesToCategories` needs at least one line whose product is in one of those categories. A coupon with both needs both, and one line can satisfy both. A percentage or fixed coupon then discounts the whole subtotal, not only the matching lines.

## Slugs

Products and categories have a unique `slug`. Leave it empty and it is generated from the product's `title` or the category's `name` (`"Café Crème 250g"` becomes `cafe-creme-250g`). When that slug is taken, the plugin appends a number (`blue-shirt-2`, `blue-shirt-3`).

A slug you enter yourself is kept as entered and is not regenerated when the title changes. If it is already in use, the save is rejected with a validation error on `slug`. Clear the slug to have it generated again.

`slugify` is exported.

Whether a generated slug is taken is checked with a read. Two documents with the same title saved at the same moment can pick the same slug, and the unique index then rejects one of them.

## Extending and renaming collections

A collection extender is a function that receives one of the plugin's collections and returns the collection to use. Add fields, hooks or access rules, or return another `slug` to rename it. It is called twice while the config is built, so it must not have side effects.

```typescript
payloadEcommerce({
  collections: {
    carts: 'baskets',
    products: (base) => ({
      ...base,
      fields: [...base.fields, { name: 'brand', type: 'text' }],
    }),
  },
})
```

The relationships between the collections, the hooks and the helpers follow the configured slugs, so `getEcommerce(payload)` needs no slug arguments. `getEcommerceSlugs(payload)` returns the slugs in use. The TypeScript types of the helper results do not follow a rename by themselves; see [Typed results](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#typed-results).

The atomic stock and coupon statements need the default column names. A custom `dbName` on the stock or usage fields makes the plugin fall back to a slower, non-atomic update (see [Database details](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md)).

## The `disabled` option

`disabled: true` keeps the five collections with their fields and access rules, so the database schema and existing documents stay as they are. It removes the plugin's collection hooks and does not register the cart cleanup task or the [startup check](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md#startup-warning-on-databases-without-transactions). Without the hooks, slugs are not generated, cart subtotals and expiry dates are not set, and order totals, tax, coupons and stock are not handled. Use it to switch the shop's behaviour off without a schema change.

The helpers still read and write the collections in that state.

`createOrderFromCart` prices the lines, computes the `total` from the amounts you pass and stores the order, but the order gets no `orderNumber` and no `accessToken`, a coupon is stored without being checked or applied, and no stock is taken.

`createOrderFromCart` still refuses a line it cannot sell: an unknown variant, no variant where the product has some, a product that is not `active`. The carts collection does not, so `addToCart` stores such a line.

The helpers still refuse a quantity that is not valid (`addToCart`, `updateCartItem`, `createOrderFromCart`), but a cart or an order saved directly is only held to the field's own minimum: at least 1, or above 0 with `allowFractionalQuantities`.
