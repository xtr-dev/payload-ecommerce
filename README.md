# Payload eCommerce

[![npm version](https://img.shields.io/npm/v/@xtr-dev/payload-ecommerce.svg)](https://www.npmjs.com/package/@xtr-dev/payload-ecommerce)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

A [Payload CMS](https://payloadcms.com) 3 plugin that adds five collections (products, categories, carts, orders, coupons) and server-side helpers for carts, checkout, coupons and stock.

It is for developers who build their own storefront and payment integration on Payload and want the data model and the order bookkeeping done. Prices and totals are computed on the server, stock is checked and taken when an order is created, coupons are validated and counted, and stock and coupon use are released when an order is cancelled or refunded.

It does not take payments, send emails, calculate shipping rates, or ship REST endpoints, React hooks or components for the storefront. There is one currency and no tax-inclusive price mode. See [Not included](#not-included).

Payload's own `@payloadcms/plugin-ecommerce` differs in three ways, according to its documentation and its package at version 3.96.0:

- It includes payment adapters (Stripe), a React provider with hooks, and multiple currencies. This plugin has none of those and no React dependency.
- It creates the order and reduces stock when a payment is confirmed, and its documentation mentions no coupons and says it does not handle taxes. This plugin creates the order before the payment, takes stock at that moment, and has coupons and a tax hook.
- It requires the exact Payload version it is released with. This plugin accepts Payload `^3.37.0`.

```typescript
// In server code, after adding the plugin to your Payload config (see Quick start)
const ecommerce = getEcommerce(payload)
const cart = await ecommerce.cart.addToCart({ sessionId, productId, quantity: 2, variant: 'Large' })
const order = await ecommerce.orders.createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress, shipping: 5 } })
// order.total is computed by the plugin, and the stock of the product is reduced by 2
```

**v0.x**: minor versions may contain breaking changes until 1.0. See [UPGRADING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/UPGRADING.md) and the [changelog](https://github.com/xtr-dev/payload-ecommerce/blob/main/CHANGELOG.md).

## Contents

[Requirements](#requirements) · [Quick start](#quick-start) · [Security](#security) · [Checkout](#checkout) · [Connecting payments](#connecting-payments) · [Guest checkout and order links](#guest-checkout-and-order-links) · [Access control](#access-control) · [Options](#options) · [Prices, money and totals](#prices-money-and-totals) · [Tax](#tax) · [Coupons](#coupons) · [Stock](#stock) · [When an order is rejected](#when-an-order-is-rejected) · [Database support](#database-support) · [Limits and known caveats](#limits-and-known-caveats) · [Not included](#not-included)

Reference pages: [collections and fields](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md) · [helpers, hooks and exports](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md) · [order rejections](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/order-rejections.md) · [database details](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md)

## Requirements

| Requirement | Details |
| --- | --- |
| Payload | `^3.37.0` (the only peer dependency). Developed on 3.94. CI runs the tests on 3.37.0 and 3.94.2. Scheduling the cart cleanup task needs 3.49.0 or later |
| Node.js | `^18.20.2` or `>=20.9.0`. The package is ESM only |
| Database | `@payloadcms/db-postgres`, `@payloadcms/db-mongodb` or `@payloadcms/db-sqlite`. They differ in what happens when something fails halfway. See [Database support](#database-support) |
| Your Payload config | An auth collection for customers (`users` by default), an upload collection for product images (`media` by default) and an `editor`, because the product description is a rich text field. Without the upload collection or the editor the config fails to build (`InvalidFieldRelationship`, `MissingEditorProp`) |

The plugin has no React code and no admin components, so it needs no particular Next.js or React version and no `generate:importmap` run. It reads no environment variables of its own.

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

On SQLite, and on MongoDB without a replica set, the plugin logs one warning at startup that writes spanning several documents are not atomic. The shop works. [Database support](#database-support) says what differs.

### 4. Create a product and order it

Run this on the server, for example in a script. Only products with status `active` can be ordered or read by visitors, and the status defaults to `draft`.

```typescript
import config from '@payload-config'
import { getEcommerce } from '@xtr-dev/payload-ecommerce'
import { randomUUID } from 'crypto'
import { getPayload } from 'payload'

const payload = await getPayload({ config })
const ecommerce = getEcommerce(payload)

const product = await payload.create({
  collection: 'products',
  data: {
    title: 'Blue Shirt',
    price: 25, // a plain number, see "Prices, money and totals"
    status: 'active',
    inventory: { trackQuantity: true, quantity: 10 },
    variants: [{ name: 'Medium' }, { name: 'Large', price: 27 }],
  },
})

const cart = await ecommerce.cart.addToCart({
  sessionId: randomUUID(), // identifies a guest. Pass userId for a signed-in customer
  productId: product.id,
  quantity: 2,
  variant: 'Large', // optional: the `name` of one of the product's variants
})
// cart.subtotal is 54: two units at the Large variant's price of 27

const order = await ecommerce.orders.createOrderFromCart({
  cartId: cart.id,
  orderData: {
    customerEmail: 'ada@example.com',
    shippingAddress: { firstName: 'Ada', lastName: 'Lovelace', address1: '1 Main Street', city: 'Amsterdam', country: 'NL' },
    shipping: 5,
  },
})
// order.orderNumber 'ORD-1797001548698-790'
// order.total       59   (subtotal 54 − discount 0 + tax 0 + shipping 5)
// order.status      'pending', and order.paymentStatus too
```

The order line was priced from the product on the server. Cart lines hold no prices. The product's `inventory.quantity` went from 10 to 8 when the order was created, before any payment. The cart still exists and is empty, and the order is in the admin panel under Orders. [Connecting payments](#connecting-payments) shows how to mark it paid.

When the order cannot be created (not enough stock, an invalid coupon, a product that is no longer `active`), `createOrderFromCart` throws and the cart keeps its items. See [When an order is rejected](#when-an-order-is-rejected). [Checkout](#checkout) shows the same calls behind routes that a browser can use.

## Security

Read this before you connect the helpers to a browser. [Checkout](#checkout) applies every rule below in one example.

- **The helpers bypass access control.** `getEcommerce(payload)` calls Payload's Local API with `overrideAccess: true`. The helpers act on whatever `cartId`, `orderId`, `userId` or `sessionId` they are given and do not check that it belongs to the visitor. On Postgres and SQLite ids are sequential numbers, so a `cartId` taken from a request body lets a visitor change someone else's cart. Look the cart up from the signed-in user or from your own session cookie (`getCart(userId)`, `getCart(undefined, sessionId)`) and use the id of that cart. Where a cart id does come from a request, pass `owner: { userId }` or `owner: { sessionId }` to `updateCartItem`, `removeFromCart`, `clearCart` and `createOrderFromCart`: they then refuse a cart that belongs to someone else.
- **A guest `sessionId` must be an unguessable random value**, such as `crypto.randomUUID()`, stored in an `httpOnly` cookie. It is the only key to a guest cart.
- **`orderData` must never come from the client.** `createOrderFromCart` prices the lines from the products and computes the subtotal from them. It rejects an `orderData.subtotal` that differs from that subtotal, and lowers a `discount` that is larger than the subtotal to the subtotal. It stores `tax`, `shipping`, `discount`, `status` and `paymentStatus` as given, so an order can be created with free shipping or as `paid`. Compute shipping and tax and decide the discount and the statuses in your server code, and never copy any of them from a request body. Passing `{ overrideAccess: false, user }` to `getEcommerce` does not change this: the order is still created with full access.
- **Returned orders hold customer-facing fields only; other documents hold everything.** `createOrderFromCart`, `getOrder`, `getOrderByToken`, `getUserOrders` and `updateOrderStatus` return the order's own fields, with `user` and `coupon` as ids and each line's `product` reduced to `id`, `title`, `slug`, `sku` and `images`. The user document, the coupon document and a product's price, variants and stock are never in the result. With the default `overrideAccess: true` it does contain the order's `accessToken`, which belongs in the customer's link and nowhere else. Carts still come back with full product documents, and the result of `validateCoupon` holds the full coupon, so send a browser only the fields you picked from those.
- **A variant is optional on a line, also for a product that has variants.** Carts and orders refuse a variant name the product does not have, and carts refuse a product that is not `active`, through the helpers and through REST and GraphQL alike. A line without a variant is accepted and is priced at the product's `price` from the product's stock. A signed-in customer can save such a line to their own cart over REST, so a check in your own route does not cover it. Either give the product a `price` you are willing to sell at, or reject those lines in a `beforeChange` hook that you add to the carts collection with a [collection extender](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md#extending-and-renaming-collections).
- **Quantities can be fractions.** A cart accepts a quantity of `1.5`. Check for a whole number before you call `addToCart` or `updateCartItem`.
- **Orders cannot be created by customers through REST or GraphQL.** The default access rules allow that to admins only, because the caller of a create decides the prices. Keep it that way if you change the rules.
- **A `role` field must not be writable by customers.** If your admin check reads `role`, protect the field with field access, or anyone can make themselves a shop admin. The default check accepts a user of any auth collection with that role, not only of `userCollection`.
- **SQL injection: ids and variant names cannot break out of the plugin's SQL.** On Postgres and SQLite the stock statements are built as text, and every value in them is escaped. [`dev/textIds.spec.ts`](https://github.com/xtr-dev/payload-ecommerce/blob/main/dev/textIds.spec.ts) runs orders with ids and variant names made of quotes, backslashes and SQL fragments. This says nothing about whose cart or order an id belongs to, which is the first rule above.

## Checkout

Two route handlers for a guest storefront, each a `POST` in its own file with the imports it uses. The first adds a product to the cart and sets the session cookie. The second creates the order from the cart that belongs to that cookie.

```typescript
import config from '@payload-config'
import { getEcommerce, getOrderRejection, getRelationshipId } from '@xtr-dev/payload-ecommerce'
import { randomUUID } from 'crypto'
import { type NextRequest, NextResponse } from 'next/server'
import { getPayload } from 'payload'

// app/api/cart/route.ts
export async function POST(request: NextRequest) {
  const { productId, quantity, variant } = await request.json()
  if (!Number.isInteger(quantity) || quantity < 1) {
    return NextResponse.json({ error: 'Invalid quantity' }, { status: 400 })
  }

  const payload = await getPayload({ config })
  // The guest's key to their cart: random, and unreadable for scripts in the page.
  const sessionId = request.cookies.get('cart-session')?.value ?? randomUUID()

  let cart
  try {
    cart = await getEcommerce(payload).cart.addToCart({ sessionId, productId, quantity, variant })
  } catch (error) {
    if (!getOrderRejection(error)) throw error
    return NextResponse.json({ error: 'This product is not available' }, { status: 400 })
  }

  // `cart.items[].product` is the whole product document, stock numbers included.
  const response = NextResponse.json({
    items: (cart.items ?? []).map(({ product, quantity, variant }) => ({ product: getRelationshipId(product), quantity, variant })),
    subtotal: cart.subtotal,
  })
  const thirtyDays = 60 * 60 * 24 * 30
  response.cookies.set('cart-session', sessionId, { httpOnly: true, maxAge: thirtyDays, path: '/', sameSite: 'lax', secure: true })
  return response
}

// app/api/checkout/route.ts
export async function POST(request: NextRequest) {
  const { couponCode, email, shippingAddress } = await request.json()
  const payload = await getPayload({ config })
  const ecommerce = getEcommerce(payload)

  // The cart comes from the cookie. A cart id from the request body is never used.
  const sessionId = request.cookies.get('cart-session')?.value
  const cart = sessionId ? await ecommerce.cart.getCart(undefined, sessionId) : null
  if (!cart?.items?.length) {
    return NextResponse.json({ error: 'Your cart is empty' }, { status: 400 })
  }

  // Double-submit guard: `key` is unique, so a second request for the same unchanged cart fails here.
  const key = `${cart.id}:${cart.updatedAt}`
  try {
    await payload.create({ collection: 'checkout-locks', data: { key } })
  } catch {
    return NextResponse.json({ error: 'This order is already being placed' }, { status: 409 })
  }

  try {
    const order = await ecommerce.orders.createOrderFromCart({
      cartId: cart.id,
      // Only these values come from the visitor. Amounts and statuses are decided here.
      orderData: { couponCode, customerEmail: email, shipping: 5, shippingAddress },
    })
    const { accessToken, orderNumber, total } = order
    return NextResponse.json({ accessToken, orderNumber, total })
  } catch (error) {
    // A validation error means that no order was created, so the customer may try again.
    if ((error as Error).name !== 'ValidationError') throw error
    await payload.delete({ collection: 'checkout-locks', where: { key: { equals: key } } })
    const reason = getOrderRejection(error)?.reason ?? 'invalid_address'
    return NextResponse.json({ error: `Order refused: ${reason}` }, { status: 400 })
  }
}
```

The guard needs one collection of your own, `checkout-locks`, with a single field `{ name: 'key', type: 'text', required: true, unique: true }` and every `access` function (`create`, `read`, `update`, `delete`) set to `() => false`, so that only server code reaches it.

For a signed-in customer, take the user from `payload.auth({ headers: request.headers })` and pass `userId` to `addToCart` and `getCart` in place of the session id.

### Double submits and a failed cart update

`createOrderFromCart` writes twice: it creates the order, then empties the cart. It has no protection of its own against a second call.

- **Two calls for one cart at the same moment** both read the full cart, and each creates an order and takes stock. A call that starts after the cart was emptied throws `Cart is empty or not found`. The `checkout-locks` key above stops the simultaneous case: of three requests sent together, one gets the order and two get status 409.
- **When emptying the cart fails**, `createOrderFromCart` throws the error of that update. The order exists and holds its stock, the caller never receives it, and the cart is still full. A retry without a guard creates a second order. In the example the error is not a validation error, so the lock stays and a retry gets 409 until the cart changes. Find the order in the admin panel, and delete the lock if there is none.
- On a database with transactions you can also pass a `req` that holds a transaction, as in `getEcommerce(payload, { req })`. Both writes join it, and killing the transaction on an error leaves no order.

Locks are never deleted after a successful order. Delete old ones from a scheduled job.

## Connecting payments

The plugin stores three payment fields on an order and never sets them itself: `paymentStatus` (`pending`, `paid`, `failed`, `refunded`), `paymentMethod` (free text) and `paymentId` (free text, for the provider's transaction id). No helper writes `paymentStatus`; update the order with the Local API.

A typical flow:

1. **Checkout.** Call `createOrderFromCart`. The order is `pending` / `pending` and holds its stock and coupon use from this moment.
2. **Start the payment** for `order.total` with your provider. Take the amount from the order, not from the browser. Put the order's id in the payment's metadata and store the provider's id on the order as `paymentId`.
3. **Webhook.** In the route your provider calls, verify the provider's signature, find the order from the metadata and update it. This is also the place to send the confirmation email, or to queue a job that sends it.

   ```typescript
   // Paid
   await payload.update({ collection: 'orders', id: orderId, data: { paymentStatus: 'paid', status: 'processing' } })

   // Failed or expired: cancelling is what releases the stock and the coupon use
   await payload.update({ collection: 'orders', id: orderId, data: { paymentStatus: 'failed', status: 'cancelled' } })
   ```

4. **Abandoned orders.** A customer who closes the payment page leaves a `pending` order that keeps its stock. Nothing expires such orders. Cancel them from your own scheduled job:

   ```typescript
   const cutoff = new Date(Date.now() - 60 * 60 * 1000).toISOString() // older than one hour

   const { docs } = await payload.find({
     collection: 'orders',
     depth: 0,
     limit: 100,
     where: { status: { equals: 'pending' }, paymentStatus: { equals: 'pending' }, createdAt: { less_than: cutoff } },
   })
   for (const order of docs) {
     await ecommerce.orders.updateOrderStatus({ orderId: order.id, status: 'cancelled' })
   }
   ```

> **Stock and coupon use follow `status`, never `paymentStatus`.** Setting `status` to `cancelled` or `refunded` releases them, once. Setting only `paymentStatus` to `failed` or `refunded` releases nothing.

`updateOrderStatus` is a `payload.update` of `status`, so the two ways of cancelling above do the same. A cancelled order that is reopened does not take stock or count the coupon again, so create a new order instead.

The demo in this repository wires this up with [@xtr-dev/payload-billing](https://github.com/xtr-dev/payload-billing): a hook on the payments collection in [`dev/payload.config.ts`](https://github.com/xtr-dev/payload-ecommerce/blob/main/dev/payload.config.ts) copies the payment status to the order.

## Guest checkout and order links

A cart belongs to a user (`userId`) or to a guest session (`sessionId`). `addToCart` and `getCart` look the cart up by `userId` when one is given and by `sessionId` otherwise, and throw `Either userId or sessionId is required` when both are missing.

An order created from a guest cart has no `user`. Pass `customerEmail` in `orderData` so that you can reach the customer. The billing address defaults to the shipping address.

Guest carts and guest orders are not reachable through REST or GraphQL except by an admin. A guest gets back to their order with its access token. Every order gets an `accessToken` when it is created: 32 random bytes written as 43 URL-safe characters. Put it in the link you give the customer and look the order up with it:

```typescript
// After checkout, with the values the checkout route returned:
redirect(`/orders/${orderNumber}?token=${accessToken}`)

// On the order page, with values straight from the URL:
const order = await ecommerce.orders.getOrderByToken({ orderNumber, token }) // or { orderId, token }
if (!order) notFound()
```

- `getOrderByToken` returns the order only when the token is that order's token, and `null` otherwise. A wrong token, an order that does not exist and input that is not a string all give the same `null`, so order numbers cannot be probed. The token is compared in constant time.
- It reads with full access, also for helpers created with `overrideAccess: false`, because holding the token is the permission.
- The order it returns has `user` and `coupon` as ids and a short product per line (see [Security](#security)), so the page can render it as it is.
- Whoever has the link can see the order. A token in a URL ends up in server logs and browser history, and in the `Referer` header of requests the page makes unless the page sets a `Referrer-Policy`. The plugin does not expire or rotate tokens.
- The plugin generates the token on create and never changes it. The field cannot be read, written or filtered on through REST, GraphQL, the admin panel or the Local API with `overrideAccess: false`, also not by admins.
- Orders created before 0.3.0 have no token and are never returned by `getOrderByToken`. See [UPGRADING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/UPGRADING.md).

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
- A coupon's `usageCount` cannot be changed through the admin panel, REST or GraphQL. The plugin counts it.

### Who is an admin

The `isAdmin` option decides. The default is `defaultIsAdmin` (exported): a signed-in user whose `role` is `'admin'` or whose `roles` array contains `'admin'`. When staff have their own auth collection, pass `isAdmin: ({ req }) => req.user?.collection === 'admins'`.

When customers and shop staff share one users collection, add a `role` field to it and protect it:

```typescript
{
  name: 'role',
  type: 'select',
  options: ['admin', 'customer'],
  defaultValue: 'customer',
  required: true,
  // Without these a customer could make themselves an admin through the REST API.
  access: { create: ({ req }) => req.user?.role === 'admin', update: ({ req }) => req.user?.role === 'admin' },
}
```

With this field access nobody can set the first admin's role through the API. Set it from server code, where the Local API bypasses access control: `payload.update({ collection: 'users', id, data: { role: 'admin' } })`.

To change a rule, set `access` in a [collection extender](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md#extending-and-renaming-collections). To have the helpers enforce the rules for a signed-in user, see [Helpers that run as a user](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#helpers-that-run-as-a-user).

## Options

Every option is optional. The options type is exported as `PayloadEcommerceConfig`.

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `isAdmin` | `({ req }) => boolean \| Promise<boolean>` | `role === 'admin'` or `roles` includes `'admin'` | Who manages the shop. See [Who is an admin](#who-is-an-admin) |
| `userCollection` | `string` | `'users'` | Auth collection that the `user` field of orders and carts relates to, and whose users own their carts and orders |
| `mediaCollection` | `string` | `'media'` | Upload collection that product `images` relate to |
| `collections.products`, `.categories`, `.orders`, `.carts`, `.coupons` | `string \| CollectionExtender` | `'products'`, `'categories'`, `'orders'`, `'carts'`, `'coupons'` | A string renames the collection. A function extends it |
| `roundMoney` | `(amount: number) => number` | two decimals | Rounds every amount the plugin calculates. Pass `Math.round` for prices in integer cents. See [Prices, money and totals](#prices-money-and-totals) |
| `hooks.calculateTax` | `(orderData) => number \| Promise<number>` | none | Returns the tax of an order. See [Tax](#tax) |
| `hooks.beforeCreateOrder` | `(data) => Promise<data>` | none | Receives the data of a new order before its total is computed and returns the data to save. A throw fails the create before anything is written |
| `hooks.afterCreateOrder` | `(order) => Promise<void>` | none | Runs after the order's stock was taken, before the database commit. A throw cancels the order, so do not send emails here |
| `cartCleanupTask` | `boolean \| { schedule: { cron: string; queue: string }[] }` | `false` | Registers the jobs task that deletes expired carts. See [Cart expiry and cleanup](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#cart-expiry-and-cleanup) |
| `disabled` | `boolean` | `false` | Keeps the collections and their access rules, removes the plugin's hooks. See [the `disabled` option](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md#the-disabled-option) |

Both order hooks run for every order that is created, also through the Local API, REST and the admin panel, and receive no `req`. See [Order hooks](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#order-hooks).

A collection extender is a function that receives one of the plugin's collections and returns the collection to use, for example `products: (base) => ({ ...base, fields: [...base.fields, { name: 'brand', type: 'text' }] })`. See [Extending and renaming collections](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md#extending-and-renaming-collections).

## Prices, money and totals

A cart or order line is its product and, optionally, the `name` of one of that product's variants, matched exactly. A variant is one name with an optional price and stock number of its own. There are no option dimensions such as size and colour. The exported `resolveUnitPrice(product, variant?)` returns what a unit costs: the variant's own price when it has one, else `product.price`. A variant price of `0` is a real price. The cart subtotal and `createOrderFromCart` use this function, and it has no server-only imports, so use it wherever your storefront shows a line price.

The plugin stores amounts as plain numbers and has no currency field. Use major units (`19.99`) or integer minor units (`1999` cents), and the same one everywhere. The plugin rounds what it calculates itself with the `roundMoney` option: cart subtotals, line totals, coupon discounts, the result of your `calculateTax` hook and order totals. The default rounds to two decimals, which suits major units. For integer cents pass `roundMoney: Math.round`, so that 10% of 1995 is 200 and not 199.5. Amounts you pass in yourself (prices, `shipping`, a manual `discount`) are stored as given.

The plugin computes `total = subtotal − discount + tax + shipping` when an order is saved. A `total` passed by the caller is ignored, and the total is never negative. A `discount` larger than the subtotal is lowered to the subtotal when the order is saved, so tax and shipping are still charged on a fully discounted order. On update it is recomputed only when an amount differs from the stored order. To show the same total before the order exists, use `ecommerce.orders.calculateTotal({ subtotal, discount, tax, shipping })`.

## Tax

Tax is an amount added on top of the subtotal. Without a `calculateTax` hook the tax of an order is the `tax` passed by the caller, or 0. With the hook, the plugin calls it for every new order and stores what it returns, rounded with `roundMoney`:

```typescript
const rates: Record<string, number> = { CA: 0.0725, NY: 0.08875, TX: 0.0625 }

payloadEcommerce({
  hooks: {
    calculateTax: ({ subtotal, discount, shippingAddress }) =>
      (subtotal - discount) * (rates[shippingAddress?.state ?? ''] ?? 0),
  },
})
```

The hook receives `{ items, subtotal, discount, shipping, shippingAddress, billingAddress }`. `items` are the order lines (`product`, `variant`, `quantity`, `price`, `total`), and from `createOrderFromCart` a line's `product` is the id, not the document. `discount` is the coupon's discount when the order has a coupon.

- A negative result is stored as 0.
- On update, the hook runs only when the items, an amount or an address differ from the stored order, so a status update does not re-tax an order.
- When the hook throws, or returns something that is not a finite number, the create or update fails with `Order was not created: tax could not be calculated (<the hook's message>)` and nothing is written. The hook's own error is on the thrown error's `cause`. To accept orders while your tax service is down, catch the error inside the hook and return a fallback amount.

For prices that already include VAT, do not configure the hook, and work out the VAT portion for display yourself.

## Coupons

A coupon is applied when an order is created with it. Pass its code as `orderData.couponCode` to `createOrderFromCart`. The orders collection checks the coupon, in this order:

1. its status is `active`, and now is within `validFrom` and `validUntil`;
2. `usageCount` is below `usageLimit`;
3. the customer's earlier orders with this coupon are below `customerLimit`. Cancelled and refunded orders do not count, and an order without a `user` cannot use a coupon that has a `customerLimit`;
4. `subtotal` is at least `minPurchase`;
5. when `appliesToProducts` is set, at least one order line is for one of those products;
6. when `appliesToCategories` is set, at least one line's product is in one of those categories.

A coupon with both restrictions has to pass both checks (AND). One line can satisfy both.

When a check fails the order is rejected (see [When an order is rejected](#when-an-order-is-rejected)). Otherwise the plugin sets `discount` to a percentage of the subtotal capped by `maxDiscount`, or to the fixed amount, never more than the subtotal. The discount applies to the whole subtotal, also for a restricted coupon. A `freeShipping` coupon sets `shipping` to 0. A `discount` passed together with a coupon is ignored. The coupon's `usageCount` goes up by one, and down again when the order is cancelled or refunded.

To show a discount before the order exists, call `ecommerce.coupons.validateCoupon({ code, cartTotal, userId, productIds, categoryIds })`. It runs the same checks without using the coupon and returns `{ valid, discount, freeShipping, reason?, coupon? }`. `coupon` is the whole document, so send the browser only the other fields. See [Previewing a coupon](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#previewing-a-coupon) for the reasons. `applyCoupon` is `validateCoupon` with positional arguments and, despite its name, applies nothing.

## Stock

Products with `inventory.trackQuantity` have stock. A variant with its own `inventory` number is tracked separately. A line without a variant, or for a variant whose `inventory` is empty, draws from the product's `inventory.quantity`. There is no backorder option: a tracked product cannot be ordered beyond its stock.

When an order is created with any status except `cancelled` or `refunded`, the plugin checks the stock and rejects an order that asks for more than is available. It then takes the stock and counts the coupon use, each with one conditional database statement, so two orders placed at the same moment for the last unit cannot both succeed. If anything fails after that, including your `afterCreateOrder` hook, the order is not created and what it took is released.

When the order's status changes to `cancelled` or `refunded`, its stock and coupon use are released, once. That also holds when the order is cancelled twice by a double submit. The read-only fields `inventoryReduced` and `couponUsageCounted` record what an order still holds.

## When an order is rejected

An order that is refused for its stock, its coupon or one of its lines fails with an `OrderRejectedError`, whether it was created with `createOrderFromCart`, the Local API, REST or the admin panel. `createOrderFromCart` also throws it for an `orderData.subtotal` that does not match the cart's lines. It is a Payload `ValidationError` (HTTP 400, reported on `items`, `coupon` or `subtotal`) whose `message` is the English reason. `getOrderRejection(error)` returns the cause as data, or `undefined` for any other error:

```typescript
const rejection = getOrderRejection(error) // in the catch of createOrderFromCart, as in the checkout route
// { type: 'stock', reason: 'out_of_stock', product, variant?, requested, available? }
// { type: 'line', reason: 'unknown_variant' | 'product_unavailable', product, variant? }
// { type: 'coupon', reason: CouponRefusalReason, minPurchase? }
// { type: 'amount', reason: 'subtotal_mismatch', expected, received }
// undefined: not a rejection, but a missing address, a failing hook or the database
```

A cart refuses a new line for an unknown variant name or a product that is not `active` with the same error, so `getOrderRejection` reads it from a failed `addToCart` too. A line that is already in a cart is not checked again until `createOrderFromCart`, which then rejects the order until the line is removed. The other cart errors are plain `Error` objects. Every field of a rejection, and where each kind of line is refused, is in [Order rejections](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/order-rejections.md).

## Database support

The claim "two simultaneous orders cannot oversell" depends on the database adapter. The plugin's tests assert the atomic statements on the three adapters below, on Payload 3.37 and 3.94.

| Adapter | Atomic stock and coupon statements | Transactions | What a failure halfway does |
| --- | --- | --- | --- |
| `@payloadcms/db-postgres` | Yes | Yes | Everything is rolled back |
| `@payloadcms/db-mongodb`, replica set named in the connection URL | Yes | Yes | Everything is rolled back. See the write conflict note below |
| `@payloadcms/db-mongodb` without a replica set | Yes | No | The plugin undoes a failed create itself. A cancellation that fails halfway is not undone |
| `@payloadcms/db-sqlite` | Yes | No, unless the adapter is given `transactionOptions` | The same as MongoDB without a replica set |
| Other adapters, such as Vercel Postgres and D1 | Not tested | Not tested | |

- **MongoDB write conflicts.** Simultaneous orders for the same product can fail with MongoDB's transient write conflict even when enough stock is left. Nothing is oversold. The error is a `MongoServerError` with `code` 112 or with `'TransientTransactionError'` in its `errorLabels` array. Call `createOrderFromCart` again when you see it.
- **Startup warning.** On a database without transactions the plugin logs `Writes spanning several documents are not atomic on this database` once. Set the environment variable `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING` to `true` to silence it.
- **Cancelling without transactions.** Releasing a cancelled order's stock is one statement per product or variant. When one fails halfway, the order is already cancelled and only part of its stock is back. Correct the rest with `ecommerce.products.restoreInventory`.

The startup check, the non-atomic fallback and its `No atomic` log warning, the SQL statements and the tested versions are described in [Database details](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md).

## Limits and known caveats

Caveats that concern security are under [Security](#security), unpaid orders under [Connecting payments](#connecting-payments), and database differences under [Database support](#database-support). The rest:

- **A shipping address is always required**, also for digital goods: `firstName`, `lastName`, `address1`, `city` and `country`.
- **Carts expire 30 days after their last change and are then treated as absent**, but stay in the database until you delete them. See [Cart expiry and cleanup](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#cart-expiry-and-cleanup) for the three ways to do that.
- **`addToCart` does not check stock.** A cart can hold more units than are in stock, and the order is then rejected.
- **Cart prices are not frozen.** The order is priced from the products at the moment it is created, which can differ from the subtotal the customer last saw.
- **Editing the items or the coupon of an existing order does not adjust stock, coupon use or discount.** This is reachable from the admin panel. Cancel the order and create a new one instead.
- **Order numbers** are a timestamp plus three random digits. A collision is rejected by the unique index and fails the create.
- **Generated slugs** are checked with a read. Two documents with the same title saved at the same moment can pick the same slug, and the unique index then rejects one.
- **`getUserOrders` returns the first 10 orders** and has no paging arguments. The [helpers reference](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#order-helpers) shows the `payload.find` call for the next page.
- **No helper merges a guest cart into a user's cart at sign-in.** Read the guest cart and add its lines to the user's cart yourself.

## Not included

- Payments. See [Connecting payments](#connecting-payments).
- Emails. Send them from your payment webhook or from a queued job, not from `afterCreateOrder`.
- Shipping rates. Pass the `shipping` amount you calculated.
- REST endpoints for carts and checkout, and React hooks or components. [Checkout](#checkout) shows the routes to write.
- A currency field and multiple currencies.
- Tax-inclusive prices and tax rates. Tax is one amount per order from your hook.
- Partial refunds and partial cancellations. Releasing stock is for the whole order.
- Low-stock alerts, backorders and stock reservations with a time limit.
- Localized product fields. Add `localized: true` with a collection extender.

## Demo, contributing and license

The [`dev` directory](https://github.com/xtr-dev/payload-ecommerce/tree/main/dev) holds a Next.js storefront built on the plugin, with payments through @xtr-dev/payload-billing's test provider. Clone the repository and run `pnpm install` and `pnpm dev` to try it. It is not a reference for the [Security](#security) rules: its cart routes send whole cart documents, with full product documents, to the browser. Start from the routes under [Checkout](#checkout).

Development setup and tests are in [CONTRIBUTING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/CONTRIBUTING.md), upgrade notes in [UPGRADING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/UPGRADING.md), and issues go to [GitHub](https://github.com/xtr-dev/payload-ecommerce/issues).

MIT © [xtr.dev](https://github.com/xtr-dev)
