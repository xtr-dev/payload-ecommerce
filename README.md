# Payload eCommerce

[![npm version](https://img.shields.io/npm/v/@xtr-dev/payload-ecommerce.svg)](https://www.npmjs.com/package/@xtr-dev/payload-ecommerce)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

A [Payload CMS](https://payloadcms.com) 3 plugin that adds five collections (products, categories, carts, orders, coupons) and server-side helpers for carts, checkout, coupons and stock.

It is for developers who build their own storefront and payment integration on Payload and want the data model and the order bookkeeping done: prices and totals computed on the server, stock checked and reduced when an order is created, coupons validated and counted, and stock and coupon use given back when an order is cancelled or refunded.

It does not take payments, send emails, calculate shipping rates, or ship REST endpoints, React hooks or components for the storefront. There is one currency and no tax-inclusive price mode. See [Not included](#not-included).

```typescript
import { getEcommerce } from '@xtr-dev/payload-ecommerce'

const ecommerce = getEcommerce(payload)

const cart = await ecommerce.cart.addToCart({ sessionId, productId, quantity: 2, variant: 'Large' })
const order = await ecommerce.orders.createOrderFromCart({
  cartId: cart.id,
  orderData: { shippingAddress, customerEmail: 'ada@example.com', shipping: 5 },
})
// order.total is computed by the plugin, and the stock of the product is reduced by 2
```

**v0.x**: minor versions may contain breaking changes until 1.0. See [UPGRADING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/UPGRADING.md) and the [changelog](https://github.com/xtr-dev/payload-ecommerce/blob/main/CHANGELOG.md).

## Contents

- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Security](#security)
- [Connecting payments](#connecting-payments)
- [Guest checkout and order links](#guest-checkout-and-order-links)
- [Access control](#access-control)
- [Options](#options)
- [Collections](#collections)
- [Helpers](#helpers)
- [Prices, money and totals](#prices-money-and-totals)
- [Tax](#tax)
- [Coupons](#coupons)
- [Stock](#stock)
- [When an order is rejected](#when-an-order-is-rejected)
- [Cart expiry and cleanup](#cart-expiry-and-cleanup)
- [Database support](#database-support)
- [Limits and known caveats](#limits-and-known-caveats)
- [Not included](#not-included)
- [Demo, contributing and license](#demo-contributing-and-license)

## Requirements

| | |
| --- | --- |
| Payload | `^3.37.0` (the only peer dependency). Developed on 3.94. CI runs the tests on 3.37.0 and 3.94.2. Scheduling the cart cleanup task needs 3.49.0 or later |
| Node.js | `^18.20.2` or `>=20.9.0` |
| Database | `@payloadcms/db-postgres`, `@payloadcms/db-mongodb` or `@payloadcms/db-sqlite`. They differ in what happens when something fails halfway. See [Database support](#database-support) |
| Your Payload config | An auth collection for customers (`users` by default), an upload collection for product images (`media` by default) and an `editor`, because the product description is a rich text field. Without the upload collection or the editor the config fails to build (`InvalidFieldRelationship`, `MissingEditorProp`) |

The plugin has no React code and no admin components, so it needs no particular Next.js or React version and no `generate:importmap` run. It reads no environment variables of its own. One variable of a dependency silences a startup warning (see [Database support](#database-support)).

## Quick start

### 1. Install

```bash
pnpm add @xtr-dev/payload-ecommerce
```

### 2. Add the plugin and say who the admin is

```typescript
import { buildConfig } from 'payload'
import { payloadEcommerce } from '@xtr-dev/payload-ecommerce'

export default buildConfig({
  // ...your collections (users, media), db, editor and secret
  plugins: [
    payloadEcommerce({
      // Everyone who can sign in to `users` manages the shop.
      // Use this only while customers have no account in that collection.
      isAdmin: ({ req }) => req.user?.collection === 'users',
    }),
  ],
})
```

`isAdmin` is the one option you cannot skip on a stock `users` collection. The collections are locked down by default, and the default admin check accepts only a user whose `role` is `'admin'` or whose `roles` array contains `'admin'`. A users collection without either field has no admins, so nobody can create a product in the admin panel. When customers sign in to the same collection, use a `role` field instead; see [Access control](#access-control).

### 3. Update the database schema and the types

- **Postgres and SQLite**: the plugin adds tables. In development Payload pushes the schema on start. For a database you manage with migrations, run `payload migrate:create` and `payload migrate`. Do the same after upgrading the plugin, because a release can add fields.
- **MongoDB**: nothing to do.
- Run `payload generate:types` so that the helpers return your generated `Product`, `Cart`, `Order` and `Coupon` types.

### 4. Create a product

Sign in to the admin panel and create a product in the Products collection, or do it from server code. Only products with status `active` are readable by visitors, and the status defaults to `draft`.

```typescript
const product = await payload.create({
  collection: 'products',
  data: {
    title: 'Blue Shirt',
    price: 25,
    status: 'active',
    inventory: { trackQuantity: true, quantity: 10 },
    variants: [{ name: 'Medium' }, { name: 'Large', price: 27 }],
  },
})
// product.slug is 'blue-shirt'
```

### 5. Add it to a cart, create the order, mark it paid

Run this on the server: in a server action, a route handler or a script.

```typescript
import { randomUUID } from 'crypto'
import { getEcommerce } from '@xtr-dev/payload-ecommerce'

const ecommerce = getEcommerce(payload)

// A guest is identified by a random id that you keep in a cookie (see "Security").
const sessionId = randomUUID()

const cart = await ecommerce.cart.addToCart({
  sessionId, // or userId for a signed-in customer
  productId: product.id,
  quantity: 2,
  variant: 'Large', // optional: the `name` of one of the product's variants
})
// cart.subtotal is 54: two units at the Large variant's price of 27

const order = await ecommerce.orders.createOrderFromCart({
  cartId: cart.id,
  orderData: {
    customerEmail: 'ada@example.com',
    shippingAddress: {
      firstName: 'Ada',
      lastName: 'Lovelace',
      address1: '1 Main Street',
      city: 'Amsterdam',
      country: 'NL',
    },
    shipping: 5,
  },
})
// order.orderNumber   'ORD-1797001548698-790'
// order.subtotal      54
// order.total         59   (subtotal − discount + tax + shipping)
// order.status        'pending'
// order.paymentStatus 'pending'

// After your payment provider confirms the payment:
await payload.update({
  collection: 'orders',
  id: order.id,
  data: { paymentStatus: 'paid', paymentId: 'pi_123', status: 'processing' },
})
```

What happened:

- The order line was priced from the product on the server (27 per unit). The cart holds no prices.
- The product's `inventory.quantity` went from 10 to 8 when the order was created, before any payment. See [Connecting payments](#connecting-payments) for what to do with orders that are never paid.
- The cart still exists and is empty (`items: []`, `subtotal: 0`). The next `addToCart` for the same `sessionId` reuses it.
- The order is visible in the admin panel under Orders. It has an `accessToken` for a link that lets the guest see it. See [Guest checkout and order links](#guest-checkout-and-order-links).

When the order cannot be created (not enough stock, an invalid coupon, a product that is no longer `active`), `createOrderFromCart` throws and the cart keeps its items. See [When an order is rejected](#when-an-order-is-rejected).

## Security

Read this before you connect the helpers to a browser.

- **The helpers bypass access control.** `getEcommerce(payload)` calls Payload's Local API with `overrideAccess: true`. The helpers act on whatever `cartId`, `orderId`, `userId` or `sessionId` they are given and do not check that it belongs to the visitor. On Postgres and SQLite ids are sequential numbers, so a `cartId` taken from a request body lets a visitor change someone else's cart. Look the cart up from the signed-in user or from your own session cookie (`getCart(userId)`, `getCart(undefined, sessionId)`) and use the id of that cart.
- **A guest `sessionId` must be an unguessable random value**, such as `crypto.randomUUID()`, stored in an `httpOnly` cookie. It is the only key to a guest cart.
- **`orderData` is trusted.** `createOrderFromCart` prices the lines from the products, but it stores `orderData.subtotal`, `discount`, `tax`, `shipping`, `status` and `paymentStatus` as given. A `subtotal` replaces the computed one without a check, a `discount` is limited only by the total not going below 0, and an order can be created as `paid`. Never copy these from a request body. Leave `subtotal` out so that it is computed, and decide `shipping`, `discount` and the statuses in your server code. Passing `{ overrideAccess: false, user }` to `getEcommerce` does not change this: the order is still created with full access.
- **Returned orders contain more than a customer should see.** `createOrderFromCart`, `getOrder`, `getUserOrders` and `getOrderByToken` return the order with its relationships populated: the full `user` document (email, the `sessions` array, every field your users collection has), the full `coupon` document (usage count, limits, internal description, restricted products) and full product documents (stock numbers per variant). With the default `overrideAccess: true` they also contain the order's `accessToken`. Pick the fields the page needs before you send an order to a browser. The same holds for the `coupon` in the result of `validateCoupon`.
- **Orders cannot be created by customers through REST or GraphQL.** The default access rules allow that to admins only, because the caller of a create decides the prices. Keep it that way if you change the rules.
- **A `role` field must not be writable by customers.** If your admin check reads `role`, protect the field with field access, or anyone can make themselves a shop admin. The default check accepts a user of any auth collection with that role, not only of `userCollection`.
- **Ids and variant names from untrusted input are safe to pass to the helpers.** On Postgres and SQLite the stock statements carry their values in the SQL text, written as escaped literals. The tests in [`dev/textIds.spec.ts`](https://github.com/xtr-dev/payload-ecommerce/blob/main/dev/textIds.spec.ts) run orders with ids and variant names made of quotes, backslashes and SQL fragments, on Postgres also with `standard_conforming_strings` off.

## Connecting payments

The plugin stores three payment fields on an order and never sets them itself: `paymentStatus` (`pending`, `paid`, `failed`, `refunded`), `paymentMethod` (free text) and `paymentId` (free text, for the provider's transaction id). No helper writes `paymentStatus`; update the order with the Local API.

A typical flow:

1. **Checkout.** Call `createOrderFromCart`. The order is `pending` / `pending` and holds its stock and coupon use from this moment.
2. **Start the payment** for `order.total` with your provider. Take the amount from the order, not from the browser. Put the order's id in the payment's metadata and store the provider's id on the order as `paymentId`.
3. **Webhook.** In the route your provider calls, verify the provider's signature, find the order from the metadata and update it:

   ```typescript
   // Paid
   await payload.update({
     collection: 'orders',
     id: orderId,
     data: { paymentStatus: 'paid', status: 'processing' },
   })

   // Failed or expired: cancelling is what gives the stock and the coupon use back
   await payload.update({
     collection: 'orders',
     id: orderId,
     data: { paymentStatus: 'failed', status: 'cancelled' },
   })
   ```

4. **Abandoned orders.** A customer who closes the payment page leaves a `pending` order that keeps its stock. Nothing expires such orders. Cancel them from your own scheduled job:

   ```typescript
   const cutoff = new Date(Date.now() - 60 * 60 * 1000).toISOString() // older than one hour

   const { docs } = await payload.find({
     collection: 'orders',
     depth: 0,
     limit: 100,
     where: {
       and: [
         { status: { equals: 'pending' } },
         { paymentStatus: { equals: 'pending' } },
         { createdAt: { less_than: cutoff } },
       ],
     },
   })

   for (const order of docs) {
     await ecommerce.orders.updateOrderStatus({ orderId: order.id, status: 'cancelled' })
   }
   ```

Stock and coupon use follow `status` only. Setting `paymentStatus` to `failed` or `refunded` gives nothing back. Setting `status` to `cancelled` or `refunded` does, once. A cancelled order that is reopened does not take stock again, so create a new order instead.

The demo in this repository wires this up with [@xtr-dev/payload-billing](https://github.com/xtr-dev/payload-billing): a hook on the payments collection in [`dev/payload.config.ts`](https://github.com/xtr-dev/payload-ecommerce/blob/main/dev/payload.config.ts) copies the payment status to the order.

## Guest checkout and order links

A cart belongs to a user (`userId`) or to a guest session (`sessionId`). `addToCart` and `getCart` look the cart up by `userId` when one is given and by `sessionId` otherwise, and throw `Either userId or sessionId is required` when both are missing. There is no helper that merges a guest cart into a user's cart at sign-in; read the guest cart and add its lines to the user's cart yourself.

An order created from a guest cart has no `user`. Pass `customerEmail` in `orderData` so that you can reach the customer. The billing address defaults to the shipping address.

Guest carts and guest orders are not reachable through REST or GraphQL except by an admin. A guest gets back to their order with its access token. Every order gets an `accessToken` when it is created: 32 random bytes written as 43 URL-safe characters. Put it in the link you give the customer and look the order up with it:

```typescript
const order = await ecommerce.orders.createOrderFromCart({ cartId, orderData })
redirect(`/orders/${order.orderNumber}?token=${order.accessToken}`)

// On the order page, with values straight from the URL:
const order = await ecommerce.orders.getOrderByToken({ orderNumber, token }) // or { orderId, token }
if (!order) notFound()
```

- `getOrderByToken` returns the order only when the token is that order's token, and `null` otherwise. A wrong token, an order that does not exist and input that is not a string all give the same `null`, so order numbers cannot be probed. The token is compared in constant time.
- It reads with full access, also for helpers created with `overrideAccess: false`, because holding the token is the permission. It returns the populated order described under [Security](#security), so pick fields before rendering.
- Whoever has the link can see the order. A token in a URL ends up in server logs and browser history, and in the `Referer` header of requests the page makes unless the page sets a `Referrer-Policy`. The plugin does not expire or rotate tokens.
- The plugin generates the token on create and never changes it. A value passed by a caller is replaced, and an update cannot set it.
- The field cannot be read, written or used in a `where` filter through REST, GraphQL, the admin panel or the Local API with `overrideAccess: false`, also not by admins. Server code reads it with the Local API's default `overrideAccess: true`.
- `matchesOrderAccessToken(order, token)` is exported for comparing against an order you already loaded.

## Access control

The plugin sets access rules on its collections. They apply to REST, GraphQL, the admin panel and Local API calls made with `overrideAccess: false`. A "signed-in user" is a user of `userCollection` (default `users`).

| Collection | Everyone | Signed-in user | Admin |
| --- | --- | --- | --- |
| products | read `active` products | same | read and write all |
| categories | read | same | read and write all |
| coupons | nothing | nothing | read and write all |
| orders | nothing | read their own (`user` is them) | read and write all |
| carts | nothing | read, create and update their own (`user` is them) | read and write all |

- Guest carts (`sessionId`) and guest orders belong to nobody the API can identify. Only admins and server code reach them.
- A customer can create and update their own cart over REST. A cart line has no price field, and the cart's `subtotal` is recomputed from the products on every save that includes `items`, so a customer cannot set prices this way. Only an admin can change a cart's `user` and `sessionId` after it is created, and a customer cannot create a cart with a `sessionId`.
- Coupons cannot be listed or read by customers. Check a code on the server with `ecommerce.coupons.validateCoupon`.
- A coupon's `usageCount` cannot be changed through the admin panel, REST or GraphQL. The plugin counts it. Correct it through the Local API if you have to.

### Who is an admin

The `isAdmin` option decides. The default is `defaultIsAdmin` (exported): a signed-in user whose `role` is `'admin'` or whose `roles` array contains `'admin'`.

When customers and shop staff share one users collection, add a `role` field and protect it:

```typescript
{
  slug: 'users',
  auth: true,
  fields: [
    {
      name: 'role',
      type: 'select',
      options: ['admin', 'customer'],
      defaultValue: 'customer',
      required: true,
      access: {
        // Without these a customer could make themselves an admin through the REST API.
        create: ({ req }) => req.user?.role === 'admin',
        update: ({ req }) => req.user?.role === 'admin',
      },
    },
  ],
}
```

With this field access nobody can set the first admin's role through the API. Set it from server code, where the Local API bypasses access control: `payload.update({ collection: 'users', id, data: { role: 'admin' } })`.

When staff have their own auth collection, pass a check for that:

```typescript
payloadEcommerce({
  isAdmin: ({ req }) => req.user?.collection === 'admins',
})
```

### Changing a rule

Set `access` in a collection extender (see [Options](#options)). It receives the collection with the default rules applied:

```typescript
payloadEcommerce({
  collections: {
    products: (base) => ({ ...base, access: { ...base.access, read: () => true } }),
  },
})
```

### Helpers that run as a user

To have the helpers enforce the access rules for a signed-in user, pass the user or the request with `overrideAccess: false`:

```typescript
const ecommerce = getEcommerce(payload, { overrideAccess: false, user })
// or: getEcommerce(payload, { overrideAccess: false, req })

await ecommerce.cart.getCart(user.id)    // their cart
await ecommerce.orders.getOrder(orderId) // throws NotFound unless it is their order
```

In that mode cart, order and product reads, cart changes and `updateOrderStatus` run as that user. `createOrderFromCart` reads the cart as the user, so it only works on their own cart, and then creates the order with full access. Coupon validation, the inventory helpers and `getOrderByToken` always run with full access. A `req` passed without `overrideAccess: false` is only used to join its transaction.

## Options

All options are optional in the type. The options type is exported as `PayloadEcommerceConfig`.

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `isAdmin` | `({ req }) => boolean \| Promise<boolean>` | `role === 'admin'` or `roles` includes `'admin'` | Who manages the shop. See [Who is an admin](#who-is-an-admin) |
| `userCollection` | `string` | `'users'` | Auth collection that the `user` field of orders and carts relates to, and whose users own their carts and orders |
| `mediaCollection` | `string` | `'media'` | Upload collection that product `images` relate to |
| `collections.products`, `.categories`, `.orders`, `.carts`, `.coupons` | `string \| CollectionExtender` | `'products'`, `'categories'`, `'orders'`, `'carts'`, `'coupons'` | A string renames the collection. A function extends it |
| `roundMoney` | `(amount: number) => number` | two decimals | Rounds every amount the plugin calculates. Pass `Math.round` for prices in integer cents. See [Money](#money) |
| `hooks.calculateTax` | `(orderData) => number \| Promise<number>` | none | Returns the tax of an order. See [Tax](#tax) |
| `hooks.beforeCreateOrder` | `(data) => Promise<data>` | none | See [Order hooks](#order-hooks) |
| `hooks.afterCreateOrder` | `(order) => Promise<void>` | none | See [Order hooks](#order-hooks) |
| `cartCleanupTask` | `boolean \| { schedule: { cron: string; queue: string }[] }` | `false` | Registers the jobs task that deletes expired carts. See [Cart expiry and cleanup](#cart-expiry-and-cleanup) |
| `disabled` | `boolean` | `false` | Keeps the collections and their access rules, removes the plugin's hooks. See below |

### Extending and renaming collections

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

The relationships between the collections, the hooks and the helpers follow the configured slugs, so `getEcommerce(payload)` needs no slug arguments. `getEcommerceSlugs(payload)` returns the slugs in use. The TypeScript types of the helper results do not follow a rename by themselves; see [Typed results](#typed-results).

The atomic stock and coupon statements need the default column names. A custom `dbName` on the stock or usage fields makes the plugin fall back to a slower, non-atomic update (see [Database support](#database-support)).

### Order hooks

Both hooks are collection hooks on orders, so they run for every order that is created: by `createOrderFromCart`, the Local API, REST and the admin panel. They receive one argument and no `req`.

- `beforeCreateOrder(data)` receives the data of the new order after the coupon and the tax were applied and before the total is computed, and returns the data to save. Amounts you change here count in the total.
- `afterCreateOrder(order)` receives the saved order after its stock was taken and its coupon use counted. When it throws, the order is not created and both are put back. On a database with transactions it runs inside the order's transaction, before the commit.

### `disabled`

`disabled: true` keeps the five collections with their fields and access rules, so the database schema and existing documents stay as they are. It removes the plugin's collection hooks and does not register the cart cleanup task or the startup check. Without the hooks, slugs are not generated, cart subtotals and expiry dates are not set, and order totals, tax, coupons and stock are not handled. `createOrderFromCart` then fails with a validation error on `total`, because nothing computes it. Use it to switch the shop's behaviour off without a schema change, not as a way to run the helpers without hooks.

## Collections

Field names are what you use in the Local API, REST and generated types. "Set by the plugin" means a value you pass is replaced or ignored.

### Product fields

| Field | Type | Notes |
| --- | --- | --- |
| `title` | text, required | |
| `slug` | text, unique | Generated from `title` when empty. See [Slugs](#slugs) |
| `description` | rich text | |
| `price` | number, required, min 0 | |
| `compareAtPrice` | number, min 0 | A former price to show next to `price`. A value lower than `price` is ignored on save |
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

### Category fields

| Field | Type | Notes |
| --- | --- | --- |
| `name` | text, required | |
| `slug` | text, unique | Generated from `name` when empty |
| `description` | textarea | |
| `parent` | relationship to categories | Stored only. Building a tree or breadcrumb from it is up to you |

### Cart fields

| Field | Type | Notes |
| --- | --- | --- |
| `user` | relationship to `userCollection` | The signed-in owner |
| `sessionId` | text, indexed | The guest session |
| `items[].product` | relationship to products, required | |
| `items[].variant` | text | Exactly the `name` of one of the product's variants, or empty. See [Lines that are refused](#lines-that-are-refused) |
| `items[].quantity` | number, required, min 1 | Fractions are accepted |
| `subtotal` | number | Set by the plugin on every save that includes `items` |
| `expiresAt` | date | 30 days after the last change. See [Cart expiry and cleanup](#cart-expiry-and-cleanup) |

A cart holds one line per product and variant combination, so two variants of one product are two lines. Cart lines have no price. The subtotal is computed from the current product prices each time the cart is saved, so a price change shows in the cart at its next change and in the order when it is created.

### Order fields

| Field | Type | Notes |
| --- | --- | --- |
| `orderNumber` | text, unique | Generated when empty: `ORD-<timestamp>-<3 digits>` |
| `accessToken` | text | Set by the plugin. See [Guest checkout and order links](#guest-checkout-and-order-links) |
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
| `total` | number | Set by the plugin: `subtotal − discount + tax + shipping` |
| `status` | `pending` \| `processing` \| `shipped` \| `delivered` \| `cancelled` \| `refunded`, default `pending` | `cancelled` and `refunded` release stock and coupon use |
| `paymentStatus` | `pending` \| `paid` \| `failed` \| `refunded`, default `pending` | Yours to set. See [Connecting payments](#connecting-payments) |
| `paymentMethod`, `paymentId` | text | Yours to set |
| `shippingAddress` | group | `firstName`, `lastName`, `address1`, `city` and `country` are required. `address2`, `state`, `postalCode` and `phone` are optional. All are free text; `country` has no fixed format |
| `billingAddress` | group | The same fields, none required |
| `notes` | textarea | |
| `coupon` | relationship to coupons | Applied when the order is created. See [Coupons](#coupons) |
| `inventoryReduced`, `couponUsageCounted` | checkbox | Set by the plugin: what the order still holds |
| `trackingNumber`, `trackingUrl` | text | |

### Coupon fields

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

A coupon restricted to products or categories is accepted when the order has at least one matching product. A percentage or fixed coupon then discounts the whole subtotal, not only the matching lines.

### Slugs

Products and categories have a unique `slug`. Leave it empty and it is generated from the product's `title` or the category's `name` (`"Café Crème 250g"` becomes `cafe-creme-250g`). When that slug is taken, a number is appended (`blue-shirt-2`, `blue-shirt-3`). A slug you enter yourself is kept as entered and is not regenerated when the title changes. If it is already in use, the save is rejected with a validation error on `slug`. Clear the slug to have it generated again. `slugify` is exported.

## Helpers

`getEcommerce(payload, options?)` returns four namespaces: `cart`, `orders`, `coupons` and `products`. It is a plain function for server code (server actions, route handlers, hooks, scripts). Each call only reads the configured slugs, so call it wherever you need it.

Ids are strings on MongoDB and numbers on Postgres and SQLite. Every helper accepts both and converts an id to the type its collection uses, so `'5'` from a URL works on SQL databases. In the tables, `Id` means `string | number`.

Errors are plain `Error` objects with the quoted message unless the table names another class. `NotFound` is Payload's error (HTTP status 404).

### Cart helpers

| Helper | Arguments | Returns | Throws |
| --- | --- | --- | --- |
| `addToCart` | `{ productId: Id, quantity: number, variant?: string, userId?: Id, sessionId?: string }` | The cart. Creates one when the owner has none or it has expired. Adds to the quantity of an existing line for the same product and variant | `Either userId or sessionId is required`; a Payload `ValidationError` for a quantity below 1; `OrderRejectedError` for a variant the product does not have or a product that is not `active` (see [Lines that are refused](#lines-that-are-refused)) |
| `getCart` | `(userId?: Id, sessionId?: string)` | The owner's most recently changed cart that has not expired, or `null`. For a guest: `getCart(undefined, sessionId)` | `Either userId or sessionId is required` |
| `updateCartItem` | `{ cartId: Id, productId: Id, quantity: number, variant?: string }` | The cart. Sets the quantity of that line; 0 or less removes it | `Cart not found` (missing or expired), `Item not found in cart` |
| `removeFromCart` | `{ cartId: Id, productId: Id, variant?: string }` | The cart. Does nothing when the cart has no such line | `Cart not found` |
| `clearCart` | `(cartId: Id)` | The cart, with no lines | `Cart not found` |
| `deleteExpiredCarts` | `({ now?: Date, req? })` | `{ deleted: number }` | An error listing the carts that could not be deleted |

`variant` says which line is meant. Leaving it out means the line without a variant, never "any line of this product". The exported `isSameCartLine(item, productId, variant)` is the comparison the helpers use.

`addToCart` does not check stock; that happens when the order is created. See [Limits and known caveats](#limits-and-known-caveats).

### Order helpers

| Helper | Arguments | Returns | Throws |
| --- | --- | --- | --- |
| `createOrderFromCart` | `{ cartId: Id, orderData }`, see below | The new order, relationships populated, including `accessToken`. Empties the cart | `Shipping address is required: pass it as orderData.shippingAddress`, `Cart has expired`, `Cart is empty or not found`, `OrderRejectedError` for stock, coupon or a refused line (see [When an order is rejected](#when-an-order-is-rejected)), a tax error (see [Tax](#tax)), Payload validation errors for missing address fields |
| `getOrder` | `(orderId: Id)` | The order, depth 2 | `NotFound` |
| `getOrderByToken` | `{ orderId?: unknown, orderNumber?: unknown, token: unknown }`, exactly one of the first two | The order, depth 2, or `null` | Nothing |
| `getUserOrders` | `(userId: Id)` | A page of that user's orders, newest first, depth 2. Payload's default page size of 10; there are no paging arguments | |
| `updateOrderStatus` | `{ orderId: Id, status, trackingNumber?: string, trackingUrl?: string }` | The updated order. `status` is one of the six order statuses | `NotFound` |
| `calculateTotal` | `({ subtotal?, discount?, tax?, shipping? })` | A number: the total an order with these amounts gets, rounded with `roundMoney`. Synchronous | Nothing |

`orderData` for `createOrderFromCart`:

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `shippingAddress` | `OrderAddress` | required | |
| `billingAddress` | `OrderAddress` | the shipping address | |
| `customerEmail` | `string` | none | |
| `paymentMethod`, `notes` | `string` | none | |
| `couponCode` | `string` | none | Looked up ignoring case. An unknown code rejects the order with `not_found` |
| `coupon` | `Id` | none | The coupon's id, as an alternative to `couponCode` |
| `shipping` | `number` | 0 | Trusted. See [Security](#security) |
| `tax` | `number` | 0 | Trusted. Replaced by the `calculateTax` hook when one is configured |
| `discount` | `number` | 0 | Trusted. Ignored when the order has a coupon |
| `subtotal` | `number` | sum of the line totals | Trusted. Leave it out |
| `status`, `paymentStatus` | `string` | `'pending'` | Trusted |

`createOrderFromCart` is two writes: the order is created, then the cart is emptied. When emptying the cart fails, the order exists.

### Coupon helpers

| Helper | Arguments | Returns | Throws |
| --- | --- | --- | --- |
| `validateCoupon` | `{ code: string, cartTotal: number, userId?: Id, productIds?: Id[], categoryIds?: Id[] }` | An `ApplyCouponResult`, see [Previewing a coupon](#previewing-a-coupon). Does not use the coupon | Nothing for a refused coupon |
| `applyCoupon` | `(code, cartTotal, userId?, productIds?, categoryIds?)` | The same as `validateCoupon`, with positional arguments. It does not apply anything either | |
| `findCouponByCode` | `(code: string)` | The coupon or `null` | |
| `incrementCouponUsage` | `(id: Id, { req }?)` | The coupon. Counts one use. Orders do this themselves; call it only for uses that are not orders | `Coupon not found or its usage limit is reached` |
| `decrementCouponUsage` | `(id: Id, { req }?)` | The coupon. Gives one use back, never below 0 | `NotFound` when the coupon does not exist |

`cartTotal` is the subtotal before discount, tax and shipping: the same amount an order calls `subtotal`.

### Product helpers

| Helper | Arguments | Returns | Throws |
| --- | --- | --- | --- |
| `getProduct` | `(id: Id)`. An id, not a slug | The product, depth 2 | `NotFound` |
| `getProducts` | `({ category?: Id, status?, minPrice?, maxPrice?, search?, limit = 10, page = 1 })` | A page of products (`docs`, `totalDocs`, ...). Only `active` ones unless `status` is given | |
| `checkInventory` | `(productId: Id, quantity: number, variant?: string, { req }?)` | `{ available: boolean, quantity: number }`. `quantity` is the units in stock, `Infinity` for a product without stock tracking | `Product not found: <id>` |
| `reduceInventory` | `(productId, quantity, variant?, { req }?)` | The product. Takes units out of stock in one atomic step | `Not enough stock for "<title>": <n> requested, <m> available`, `Product not found: <id>` |
| `restoreInventory` | `(productId, quantity, variant?, { req }?)` | The product. Puts units back | `Product not found: <id>` |

To find a product by slug, use `payload.find({ collection: 'products', where: { slug: { equals: slug } } })`.

`getProducts({ search })` looks for the text in the title and the SKU, ignoring case. On SQLite and MongoDB the query also includes the description field as stored. On Postgres it does not, because Postgres stores rich text as `jsonb` and cannot match it against text.

The inventory helpers are for stock movements that are not orders. Orders move stock themselves.

### Typed results

With [generated types](https://payloadcms.com/docs/typescript/generating-types) and the default collection slugs, the helpers return your generated document types:

```typescript
const cart = await ecommerce.cart.getCart(user.id) // Cart | null
const order = await ecommerce.orders.createOrderFromCart({ cartId, orderData }) // Order
const { docs } = await ecommerce.products.getProducts() // Product[]
```

The types are those of your collections named `carts`, `coupons`, `orders` and `products`. For a renamed collection, name its type yourself. Collections you leave out keep the default:

```typescript
import type { ShopCart, ShopOrder } from './payload-types'

const ecommerce = getEcommerce<{ carts: ShopCart; orders: ShopOrder }>(payload)
```

Do the same when your config has an unrelated collection with one of those four slugs. Without generated types, and for a renamed collection without a type argument, documents are untyped (`JsonObject & TypeWithID`).

The helper types are exported as `EcommerceHelpers`, `CartHelpers`, `OrderHelpers`, `CouponHelpers` and `ProductHelpers`, and each takes the document type as a type argument. `OrderAddress`, `ValidateCouponParams` and `GetOrderByTokenParams` are exported too.

### Other exports

| Export | What it does |
| --- | --- |
| `getRelationshipId(value)` | The id of a relationship value, whether it is a bare id or a populated document |
| `isSameDocument(a, b)` | Whether two relationship values point at the same document |
| `toDocumentId(payload, collectionSlug, id)` | Converts an id to the type the collection stores, for your own Local API calls |
| `resolveUnitPrice(product, variant?)` | The unit price of a cart or order line. See [Prices](#prices) |
| `calculateOrderTotal(parts, roundMoney?)` | The function behind `orders.calculateTotal`. Without the second argument it only removes floating point noise |
| `getRoundMoney(payload)`, `roundToTwoDecimals` | The configured rounding function, and the default |
| `deleteExpiredCarts(payload, options?)`, `isCartExpired(cart)`, `CART_LIFETIME_DAYS` | See [Cart expiry and cleanup](#cart-expiry-and-cleanup) |
| `getOrderRejection(error)`, `OrderRejectedError` | See [When an order is rejected](#when-an-order-is-rejected) |
| `useEcommerce` | Deprecated name of `getEcommerce` |

## Prices, money and totals

### Prices

A cart or order line is identified by its product and, optionally, the `name` of one of that product's variants. One function decides what a unit costs. The cart subtotal and `createOrderFromCart` both use it:

```typescript
import { resolveUnitPrice } from '@xtr-dev/payload-ecommerce'

resolveUnitPrice(product)          // product.price
resolveUnitPrice(product, 'Large') // the variant's own price when it has one, else product.price
```

A variant price of `0` is a real price (a free variant). Leave the field empty to use the product's price. `resolveUnitPrice` only prices: for a variant name the product does not have it still returns the product's price, but carts and orders refuse such a line before it is priced (see [Lines that are refused](#lines-that-are-refused)). Use the same function wherever your storefront shows a line price, so that it matches the subtotal. The function has no server-only imports.

### Money

The plugin stores amounts as plain numbers and has no currency field. It does not care whether the numbers are major units (`19.99`) or integer minor units (`1999` cents), as long as you use one of them everywhere. It rounds what it calculates itself with the `roundMoney` option: a cart's subtotal, the line totals and subtotal of an order made with `createOrderFromCart`, a coupon's discount, the result of your `calculateTax` hook and the order total.

```typescript
payloadEcommerce({
  roundMoney: Math.round, // prices in integer cents: 10% of 1995 is 200, not 199.5
})
```

The default rounds to two decimals, which suits prices in major units. Amounts you pass in yourself (prices, `shipping`, a manual `discount`) are stored as given.

### Order totals

The plugin computes an order's `total` when the order is saved:

```
total = subtotal − discount + tax + shipping
```

- A `total` passed by the caller is ignored, so it can be left out.
- The total is never negative. A discount larger than the rest of the order gives 0.
- On update, the total is recomputed only when an amount differs from the stored order. A status or tracking update, or re-saving an unchanged order in the admin panel, leaves it as it was.
- To show the same total before the order exists, for example on a cart page, use `ecommerce.orders.calculateTotal({ subtotal, discount, tax, shipping })`.

## Tax

Tax is an amount added on top of the subtotal. Without a `calculateTax` hook the tax of an order is the `tax` passed by the caller, or 0. With the hook, the plugin calls it for every new order and stores what it returns:

```typescript
const rates: Record<string, number> = { CA: 0.0725, NY: 0.08875, TX: 0.0625 }

payloadEcommerce({
  hooks: {
    calculateTax: ({ subtotal, discount, shippingAddress }) => {
      const rate = rates[shippingAddress?.state ?? ''] ?? 0
      // No need to round: the plugin rounds the result with `roundMoney`
      return (subtotal - discount) * rate
    },
  },
})
```

The hook receives one object:

| Property | Value |
| --- | --- |
| `items` | The order lines: `{ product, variant?, quantity, price, total }`. `product` is whatever the order was created with; from `createOrderFromCart` that is the product's id, not the document |
| `subtotal`, `discount`, `shipping` | Numbers. `discount` is the coupon's discount when the order has a coupon, else the caller's |
| `shippingAddress`, `billingAddress` | The address groups |

- A negative result is stored as 0.
- On update, the hook runs only when the items, `subtotal`, `discount`, `shipping` or an address differ from the stored order. A status or tracking update does not re-tax an existing order, and it still works while your tax service is down.
- When the hook throws, or returns something that is not a finite number, the create or update fails with `Order was not created: tax could not be calculated (<the hook's message>)` (`not updated` for an update). The hook's own error is on the thrown error's `cause`. It is a server error (HTTP 500 through REST), not a validation error.
- Tax is calculated before anything is written. A failed create leaves no order, takes no stock and counts no coupon use, and `createOrderFromCart` leaves the cart as it was. A failed update changes nothing, including a cancellation in that same update.
- If you would rather accept orders without tax when your tax service is down, catch the error inside the hook and return a fallback amount.

For prices that already include VAT, do not configure the hook. The total is then the sum of your prices, and you work out the VAT portion for display yourself. The plugin has no tax-inclusive mode.

## Coupons

A coupon is applied when an order is created with it. Pass its code as `orderData.couponCode` to `createOrderFromCart`, or its id as `coupon` when you create the order yourself. The orders collection then:

1. Checks the coupon against the order, in this order:
   - its status is `active`;
   - now is within `validFrom` and `validUntil`;
   - `usageCount` is below `usageLimit`;
   - the customer's earlier orders with this coupon are below `customerLimit`. Cancelled and refunded orders do not count. An order without a `user` cannot use a coupon that has a `customerLimit`;
   - `subtotal` is at least `minPurchase`;
   - at least one order line matches `appliesToProducts`, and one matches `appliesToCategories`, when those are set.
2. Rejects the order with a validation error on `coupon` when a check fails (see [When an order is rejected](#when-an-order-is-rejected)).
3. Sets `discount`: a percentage of the subtotal capped by `maxDiscount`, or the fixed amount. It is rounded with `roundMoney` and never more than the subtotal. A `discount` passed together with a coupon is ignored.
4. Sets `shipping` to 0 for a `freeShipping` coupon. Its `discount` is 0.
5. Increments the coupon's `usageCount`, and gives that use back when the order is cancelled or refunded.

Tax and total are calculated after that, so they include the coupon's effect. Changing the coupon of an existing order does not recalculate it.

### Previewing a coupon

`validateCoupon` runs the same checks without using the coupon:

```typescript
const result = await ecommerce.coupons.validateCoupon({
  code: 'save10', // matched ignoring case
  cartTotal: 100, // subtotal before discount, tax and shipping
  userId, // the signed-in customer; a coupon with a customerLimit is refused without it
  productIds, // needed for product-restricted coupons
  categoryIds, // needed for category-restricted coupons
})
// { valid: true, discount: 10, freeShipping: false, coupon }
// { valid: true, discount: 0, freeShipping: true, coupon }   for a free shipping coupon
// { valid: false, discount: 0, freeShipping: false, reason: 'expired', error: 'Coupon has expired', coupon }
```

A refusal has a `reason` to word your own message from. `error` is an English description meant for logs. The first check that fails is reported.

| `reason` | The coupon is refused because |
| --- | --- |
| `not_found` | no coupon has this code (the only refusal without `coupon`) |
| `inactive` | its status is `inactive` |
| `not_yet_valid` | `validFrom` is in the future |
| `expired` | `validUntil` has passed, or its status is `expired` |
| `usage_limit` | `usageCount` has reached `usageLimit` |
| `customer_required` | it has a `customerLimit` and no `userId` was given, so the limit cannot be counted. Ask the visitor to sign in |
| `customer_limit` | the customer's orders with it have reached `customerLimit` |
| `min_purchase` | `cartTotal` is below `minPurchase`. The result also has `minPurchase`, the stored amount, to format as your shop formats money |
| `not_applicable` | it is restricted to products or categories and the cart has none of them |

The result type is exported as `ApplyCouponResult`, and the reasons as `CouponRefusalReason`. `coupon` is the whole coupon document, also on a refusal, so pick fields before sending a result to the browser. [`dev/lib/couponPreview.ts`](https://github.com/xtr-dev/payload-ecommerce/blob/main/dev/lib/couponPreview.ts) shows one way.

## Stock

Products with `inventory.trackQuantity` have stock. A variant with its own `inventory` number is tracked separately. An order line without a variant, or for a variant whose `inventory` is empty, draws from the product's `inventory.quantity`. So does a line of an order stored before variant names were checked, or whose variant was renamed since, when its stock is given back. There is no backorder option: a tracked product cannot be ordered beyond its stock.

When an order is created with any status except `cancelled` or `refunded`:

1. Stock is checked. An order asking for more than is available is rejected with a validation error on `items`, such as `Not enough stock for "Blue Shirt" (variant "M"): 3 requested, 1 available`. Lines that draw from the same stock number are added up.
2. Stock is reduced and the coupon's `usageCount` is incremented. Each is one conditional database statement ("subtract 2, but only if at least 2 are left"). Two orders placed at the same moment for the last unit cannot both succeed on the supported databases; the one that loses is rejected. See [Database support](#database-support) for the conditions.
3. The `afterCreateOrder` hook runs.

If any step fails, the order is not created. Inside a database transaction everything is rolled back. On a database without transactions the plugin puts back what it took and deletes the order.

The order records what it holds in two read-only fields, `inventoryReduced` and `couponUsageCounted`. When its status changes to `cancelled` or `refunded`, the stock is put back and the coupon use is given back, once. Later updates do nothing more. "Once" also holds when the order is cancelled and refunded at the same moment, or cancelled twice by a double submit. A value a caller passes for these two fields is ignored.

## When an order is rejected

An order that is refused for its stock, its coupon or one of its lines fails with an `OrderRejectedError`, whether it was created with `createOrderFromCart`, the Local API, REST or the admin panel. It is a Payload `ValidationError` (HTTP 400, reported on `items` or `coupon`) whose `message` is the English reason. It carries the cause as data, so you do not have to match on the text. `getOrderRejection(error)` returns that cause, or `undefined` for any other error:

```typescript
import { getOrderRejection } from '@xtr-dev/payload-ecommerce'

try {
  order = await ecommerce.orders.createOrderFromCart({ cartId, orderData })
} catch (error) {
  const rejection = getOrderRejection(error)
  if (!rejection) throw error // not a refusal: a missing address, a failing hook, the database

  if (rejection.type === 'stock') {
    // { type: 'stock', reason: 'out_of_stock', product, variant?, requested, available? }
    return { error: 'Some items in your cart are sold out', product: rejection.product }
  }
  // { type: 'coupon', reason: CouponRefusalReason, minPurchase? }
  if (rejection.type === 'line') {
    // { type: 'line', reason: 'unknown_variant' | 'product_unavailable', product, variant? }
    return { error: 'An item in your cart is no longer available', product: rejection.product }
  }
  return { error: 'This coupon cannot be used', reason: rejection.reason }
}
```

| `type` | `reason` | Other fields |
| --- | --- | --- |
| `stock` | `out_of_stock` | `product`: id of the product that is short. `variant`: the variant's name, when the variant has its own stock number and that is what is short. `requested`: units the order asks for, added up over its lines for that stock. `available`: units in stock when the order was checked |
| `line` | `unknown_variant` | `product`: id of the line's product. `variant`: the name the line gave, which is not the name of one of that product's variants |
| `line` | `product_unavailable` | `product`: id of a product that is not `active`. Only from carts and `createOrderFromCart` |
| `coupon` | a `CouponRefusalReason`, the same value [`validateCoupon`](#previewing-a-coupon) gives | `minPurchase` when the reason is `min_purchase` |

- `available` is absent when the order passed the stock check and then lost the last units to a simultaneous order. Read the product again if you want to show a number. A coupon whose last use was taken the same way is rejected with `usage_limit`.
- The same object is on the error as `error.rejection` and `error.data.rejection`. Payload sends `data` in REST and GraphQL error responses, so a client of those can pass `errors[0]` of the response body to `getOrderRejection`.
- Prefer `getOrderRejection` to `instanceof OrderRejectedError`, which fails when a bundler ends up with two copies of the plugin.
- The types are exported as `OrderRejection`, `StockOrderRejection`, `LineOrderRejection` and `CouponOrderRejection`.

The cart helpers do not have structured errors. They throw plain `Error` objects with the messages listed under [Helpers](#helpers).

### Lines that are refused

The `variant` of a cart or order line has to be exactly the `name` of one of the product's variants: `large` or `Large ` is not `Large`. Price and stock are both looked up by that name, so a near miss would be sold at the product's price from the product's stock while the order still reads as the variant. A product without variants accepts no variant name at all. Carts also refuse a product whose `status` is not `active`, so a customer cannot put a draft or archived product in a cart by its id.

| Where | Unknown variant name | Product not `active` |
| --- | --- | --- |
| Saving a cart (`addToCart`, Local API, REST, GraphQL) | refused for a line that is new to the cart | refused for a line that is new to the cart |
| `createOrderFromCart` | refused | refused |
| Creating an order directly (Local API, REST, admin panel) | refused | accepted, so that an admin can record such an order |

A line that is already stored in a cart is not checked again when the cart is saved. A cart therefore keeps working after one of its products is archived or has a variant renamed, and `createOrderFromCart` refuses the order until that line is removed. Existing orders are never checked again. The refusal from a cart is the same `OrderRejectedError`, so `getOrderRejection` reads it from a failed `addToCart` too.

## Cart expiry and cleanup

A cart expires 30 days after it was last changed. Every change moves `expiresAt` to 30 days from now, unless the change sets `expiresAt` itself.

The helpers treat an expired cart as absent: `getCart` returns `null`, `addToCart` starts a new cart, `updateCartItem`, `removeFromCart` and `clearCart` throw `Cart not found`, and `createOrderFromCart` throws `Cart has expired`.

Expired carts stay in the database until you delete them. Nothing does that on its own. Pick one of three ways:

```typescript
// 1. From your own cron job, script or endpoint
import { deleteExpiredCarts } from '@xtr-dev/payload-ecommerce'

const { deleted } = await deleteExpiredCarts(payload)
```

```typescript
// 2. As a Payload jobs task that you queue yourself
payloadEcommerce({ cartCleanupTask: true })

await payload.jobs.queue({ task: 'ecommerce-delete-expired-carts', input: {} })
```

```typescript
// 3. As a task that Payload queues on a schedule. Needs Payload 3.49.0 or later.
payloadEcommerce({
  cartCleanupTask: { schedule: [{ cron: '0 3 * * *', queue: 'nightly' }] },
})
```

The task needs no existing `jobs` config, because the plugin adds it to `jobs.tasks`. A queued job runs when something processes its queue: `jobs.autoRun`, `payload jobs:run` or `payload.jobs.run()`.

With a `schedule`, Payload queues the task at those times, provided something handles schedules for that queue: `jobs.autoRun`, or `payload.jobs.handleSchedules()` from your own cron. Task schedules were added in Payload 3.49.0. On an older version the `schedule` is ignored without an error, and the task is only registered.

## Database support

The claim "two simultaneous orders cannot oversell" depends on the database adapter. The plugin's tests assert the atomic statements on the three adapters below, on Payload 3.37 and 3.94.

| Adapter | Atomic stock and coupon statements | Transactions | What a failure halfway does |
| --- | --- | --- | --- |
| `@payloadcms/db-postgres` | Yes | Yes | Everything is rolled back |
| `@payloadcms/db-mongodb`, replica set named in the connection URL | Yes | Yes | Everything is rolled back. Simultaneous orders for the same product can fail with MongoDB's transient "write conflict" error even when enough stock is left. Nothing is oversold; retry the order |
| `@payloadcms/db-mongodb` without a replica set | Yes | No | The plugin undoes a failed create itself. See the cancellation caveat below |
| `@payloadcms/db-sqlite` | Yes | No, unless the adapter is given `transactionOptions`, which the [payload-tx README](https://github.com/xtr-dev/payload-tx#readme) advises against | The same |
| Other adapters, such as Vercel Postgres and D1 | Not tested | Not tested | |

The atomic statements use parts of the adapters that are not public API. They are used when the adapter's name is `postgres`, `sqlite` or `mongoose` and the tables have the expected columns. Otherwise, for example when the stock or usage field has a custom `dbName`, the plugin falls back to reading the value and writing it back, which can oversell or restore twice under concurrent requests. It logs a warning the first time that happens, starting with `[payload-ecommerce] No atomic`. If you see it after a Payload upgrade, please [open an issue](https://github.com/xtr-dev/payload-ecommerce/issues).

### Startup warning on databases without transactions

When Payload starts, the plugin checks whether the database runs Payload's operations in transactions and logs one warning when it does not:

```
WARN: Writes spanning several documents are not atomic on this database (SQLite). Reported for: @xtr-dev/payload-ecommerce. Set PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true to silence this warning.
```

You get it on SQLite (unless the adapter was given `transactionOptions`), on MongoDB whose connection URL names no replica set, and on any adapter set up with `transactionOptions: false`. A fresh SQLite quick start shows it. The shop works, with the caveats in this section.

The check opens a transaction and rolls it back at once. It writes nothing. When the check itself fails, the reason is logged at debug level and Payload starts as usual.

If you run without transactions on purpose, set the environment variable `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING` to `true`. The check comes from [`@xtr-dev/payload-tx`](https://github.com/xtr-dev/payload-tx), a dependency of this plugin that other plugins use too. A Payload instance gets the warning once, naming the plugins that asked, and the variable silences it for all of them.

### Cancelling without transactions

Giving back a cancelled or refunded order's stock is one statement per product or variant. Inside a transaction, a database error halfway rolls the whole update back, the cancellation included, and it can be repeated.

Without transactions nothing is rolled back. The update fails with the database's error, but the order is already cancelled, the stock of the lines before the failing one is back and the rest is not, and `inventoryReduced` is already cleared, so cancelling again restores nothing more. Compare the order's lines with the products' stock and correct the rest with `ecommerce.products.restoreInventory`. The plugin cannot repair this itself, because the lines live in different rows and no single statement covers them. Creating an order does not have this gap, because a new order can be deleted again. Use a database with transactions if this matters to you.

### Details of the SQL statements

- The adapters' raw `execute` takes no parameters, so the statements carry their values in the SQL text. Ids and variant names are written as literals that hold any text. Custom text ids may contain any character except NUL. On Postgres, text with a backslash is written as an escape string (`E'…'`), which reads the same whether or not `standard_conforming_strings` is on.
- A statement that joins a Postgres transaction runs inside a savepoint. When the database refuses it and your code catches the error, the transaction is still usable.
- The error of a refused statement has the database's reason as its message and the database's own error as `cause`. The statement and its values are not in the message.
- The statement that clears `inventoryReduced` or `couponUsageCounted` goes straight to the database and sets the order's `updatedAt` as well. The stored `updatedAt` of a cancelled order is therefore a moment later than the one in the document the update returned.

## Limits and known caveats

- **Stock is taken when the order is created, not when it is paid.** Unpaid orders hold stock until you cancel them. See [Connecting payments](#connecting-payments).
- **Editing the items of an existing order does not adjust stock.** This is reachable from the admin panel. Cancel the order and create a new one instead.
- **Reopening a cancelled or refunded order does not take stock again**, and does not count the coupon again.
- **Changing the coupon of an existing order does not recalculate it.**
- **A line without a variant is accepted for a product that has variants.** It is priced at the product's price and draws from the product's stock. If every variant costs more than the product, require a variant in your own route.
- **`addToCart` does not check stock.** A cart can hold more units than are in stock, and the order is then rejected.
- **A restricted coupon discounts the whole subtotal**, not only the matching lines.
- **Cart prices are not frozen.** The order is priced from the products at the moment it is created, which can differ from the subtotal the customer last saw.
- **`orderData` amounts and statuses are trusted**, and the helpers act on any id. See [Security](#security).
- **Returned orders are fully populated.** See [Security](#security).
- **Order numbers** are a timestamp plus three random digits. A collision is rejected by the unique index and fails the create.
- **Generated slugs** are checked with a read. Two documents with the same title saved at the same moment can pick the same slug, and the unique index then rejects one.
- **Simultaneous updates of the same order** are handled by Payload and the database, not by the plugin. Without transactions Payload can reject all but one of them, and an edit that was read before a cancellation and written after it can put the old status back. The order's stock and coupon use are still given back at most once, and an order left open that way still holds them.
- **Orders created before 0.3.0 have no access token** and are never returned by `getOrderByToken`. See [UPGRADING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/UPGRADING.md).
- **Product search does not cover the description on Postgres.**
- The database-specific caveats are under [Database support](#database-support).

## Not included

- Payments. See [Connecting payments](#connecting-payments).
- Emails. Send them from your own code, for example from the `afterCreateOrder` hook or a webhook handler.
- Shipping rates. Pass the `shipping` amount you calculated.
- REST endpoints for carts and checkout, and React hooks or components. Call `getEcommerce(payload)` from your own server actions or route handlers.
- A currency field, multiple currencies and price lists.
- Tax-inclusive prices and tax rates. Tax is one amount per order from your hook.
- Low-stock alerts, backorders and stock reservations with a time limit.
- Merging a guest cart into a user's cart.
- Localized product fields. Add them with a collection extender.

Payload also has an official ecommerce plugin, `@payloadcms/plugin-ecommerce`. This README does not compare the two.

## Demo, contributing and license

The [`dev` directory](https://github.com/xtr-dev/payload-ecommerce/tree/main/dev) of the repository holds a Next.js storefront built on the plugin: product browsing and search, a cart with coupons, a checkout, order pages, and payments through @xtr-dev/payload-billing's test provider. Its cart and checkout API routes are part of the demo, not of the plugin, and they are not a reference for the [Security](#security) rules above: the demo falls back to a shared session id and sends whole orders to the browser.

```bash
git clone https://github.com/xtr-dev/payload-ecommerce.git
cd payload-ecommerce
pnpm install
pnpm dev
```

Then open `http://localhost:3000`.

- Development setup and tests: [CONTRIBUTING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/CONTRIBUTING.md)
- Upgrade notes per version: [UPGRADING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/UPGRADING.md)
- Issues: [github.com/xtr-dev/payload-ecommerce/issues](https://github.com/xtr-dev/payload-ecommerce/issues)

MIT © [xtr.dev](https://github.com/xtr-dev)
