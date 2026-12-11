# Collections

Field reference for the five collections of `@xtr-dev/payload-ecommerce`. Setup and tasks are in the [README](https://github.com/xtr-dev/payload-ecommerce#readme).

Field names are what you use in the Local API, REST and generated types. "Set by the plugin" means a value you pass is replaced or ignored.

## Product fields

| Field | Type | Notes |
| --- | --- | --- |
| `title` | text, required | |
| `slug` | text, unique | Generated from `title` when empty. See [Slugs](#slugs) |
| `description` | rich text | |
| `price` | number, required, min 0 | |
| `compareAtPrice` | number, min 0 | A former price to show next to `price`. A value lower than `price` is not saved: a new product gets no `compareAtPrice` and an existing one keeps the value it had |
| `sku`, `barcode` | text | |
| `inventory.trackQuantity` | checkbox, default `false` | Turns stock tracking on for this product |
| `inventory.quantity` | number, min 0 | Units in stock |
| `inventory.lowStockThreshold` | number, min 0 | For your own use. The plugin sends no low-stock alerts |
| `images` | relationship to `mediaCollection`, many | |
| `categories` | relationship to categories, many | |
| `variants[]` | array | One row per variant |
| `variants[].name` | text, required | Identifies the variant on cart and order lines, matched exactly |
| `variants[].sku` | text | |
| `variants[].price` | number, min 0 | Replaces the product's price for this variant. Leave empty to use the product's price; `0` is a real price |
| `variants[].inventory` | number, min 0 | Own stock number of the variant. Leave empty to draw from `inventory.quantity` |
| `status` | `draft` \| `active` \| `archived`, default `draft` | Visitors read `active` products only |

No field is localized. Add `localized: true` to the fields you need through a collection extender.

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
| `items[].variant` | text | Exactly the `name` of one of the product's variants, or empty. See [Lines that are refused](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/order-rejections.md#lines-that-are-refused) |
| `items[].quantity` | number, required, min 1 | Fractions are accepted, so check for a whole number in your own code |
| `subtotal` | number | Set by the plugin on every save that includes `items` |
| `expiresAt` | date | 30 days after the last change. See [Cart expiry and cleanup](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#cart-expiry-and-cleanup) |
| `checkoutClaimedAt` | date, hidden in the admin panel | Set by `createOrderFromCart` while it makes an order from the cart, and to the moment of the order afterwards. Nobody can write it through REST, GraphQL or the admin panel. See [Double submits and a failed cart update](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#double-submits-and-a-failed-cart-update) |

A cart holds one line per product and variant combination, so two variants of one product are two lines. Cart lines have no price. The subtotal is computed from the current product prices each time the cart is saved, so a price change shows in the cart at its next change and in the order when it is created.

## Order fields

| Field | Type | Notes |
| --- | --- | --- |
| `orderNumber` | text, unique | Generated when empty: `ORD-<timestamp>-<3 random digits>`. A collision is rejected by the unique index and fails the create. Call again to get a new number |
| `accessToken` | text | Set by the plugin. See [Guest checkout and order links](https://github.com/xtr-dev/payload-ecommerce#guest-checkout-and-order-links) |
| `user` | relationship to `userCollection` | Empty for a guest order |
| `customerEmail` | email | Where to reach the customer of a guest order |
| `items[].product` | relationship to products, required | |
| `items[].variant` | text | |
| `items[].quantity` | number, required, min 1 | |
| `items[].price` | number, required, min 0 | Unit price at the time of the order |
| `items[].total` | number, required, min 0 | |
| `subtotal` | number, required, min 0 | Sum of the line totals |
| `discount` | number, min 0, default 0 | Set by the plugin when the order has a coupon |
| `tax` | number, min 0, default 0 | Set by the plugin when `calculateTax` is configured |
| `shipping` | number, min 0, default 0 | Set to 0 by a free shipping coupon |
| `total` | number | Set by the plugin: `subtotal − discount + tax + shipping`, never negative. On update it is computed again only when one of the amounts differs from the stored order |
| `status` | `pending` \| `processing` \| `shipped` \| `delivered` \| `cancelled` \| `refunded`, default `pending` | `cancelled` and `refunded` release stock and coupon use |
| `paymentStatus` | `pending` \| `paid` \| `failed` \| `refunded`, default `pending` | Yours to set. See [Connecting payments](https://github.com/xtr-dev/payload-ecommerce#connecting-payments) |
| `paymentMethod`, `paymentId` | text | Yours to set |
| `shippingAddress` | group | `firstName`, `lastName`, `address1`, `city` and `country` are required. `address2`, `state`, `postalCode` and `phone` are optional. All are free text; `country` has no fixed format |
| `billingAddress` | group | The same fields, none required |
| `notes` | textarea | |
| `coupon` | relationship to coupons | Applied when the order is created. See [Coupons](https://github.com/xtr-dev/payload-ecommerce#coupons) |
| `inventoryReduced`, `couponUsageCounted` | checkbox | Set by the plugin: what the order still holds |
| `trackingNumber`, `trackingUrl` | text | |

## Coupon fields

| Field | Type | Notes |
| --- | --- | --- |
| `code` | text, required, unique | Stored trimmed and in upper case. Customers can enter it in any case |
| `description` | textarea | Internal |
| `type` | `percentage` \| `fixed` \| `freeShipping`, default `percentage` | |
| `value` | number, min 0 | The percentage (10 for 10%) or the fixed amount. Not used for free shipping |
| `maxDiscount` | number, min 0 | Cap on a percentage discount |
| `minPurchase` | number, min 0 | Minimum order subtotal |
| `usageLimit` | number, min 0 | Total uses. 0 or empty means no limit |
| `usageCount` | number | Set by the plugin: orders that currently use the coupon |
| `customerLimit` | number, min 0 | Uses per customer. 0 or empty means no limit |
| `validFrom`, `validUntil` | date | Saving fails when `validFrom` is after `validUntil` |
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

Products and categories have a unique `slug`. Leave it empty and it is generated from the product's `title` or the category's `name` (`"Café Crème 250g"` becomes `cafe-creme-250g`). When that slug is taken, a number is appended (`blue-shirt-2`, `blue-shirt-3`). A slug you enter yourself is kept as entered and is not regenerated when the title changes. If it is already in use, the save is rejected with a validation error on `slug`. Clear the slug to have it generated again. `slugify` is exported.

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

`disabled: true` keeps the five collections with their fields and access rules, so the database schema and existing documents stay as they are. It removes the plugin's collection hooks and does not register the cart cleanup task or the [startup check](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md#startup-warning-on-databases-without-transactions). Without the hooks, slugs are not generated, cart subtotals and expiry dates are not set, and order totals, tax, coupons and stock are not handled. `createOrderFromCart` then fails with a validation error on `total`, because nothing computes it. Use it to switch the shop's behaviour off without a schema change. The helpers are not meant to be used in that state.
