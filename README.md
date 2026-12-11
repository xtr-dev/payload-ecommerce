# Payload eCommerce

[![npm version](https://img.shields.io/npm/v/@xtr-dev/payload-ecommerce.svg)](https://www.npmjs.com/package/@xtr-dev/payload-ecommerce)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

A [Payload CMS](https://payloadcms.com) 3 plugin that adds five collections (products, categories, carts, orders, coupons) and server-side helpers for carts, checkout, coupons and stock.

It is for developers who build their own storefront and payment integration on Payload and want the data model and the order bookkeeping done. Prices and totals are computed on the server, stock is checked and taken when an order is created, coupons are validated and counted, and stock and coupon use are released when an order is cancelled or refunded.

It does not take payments, send emails or calculate shipping rates. It ships no custom cart or checkout endpoints and no React hooks or components: the collections keep Payload's standard REST and GraphQL API, and you write the routes that call the helpers. There is one currency and no tax-inclusive price mode. Payload's own `@payloadcms/plugin-ecommerce` does include payment adapters and React hooks; see [the comparison](#compared-with-payloadcmsplugin-ecommerce).

```typescript
import config from '@payload-config'
import { getEcommerce } from '@xtr-dev/payload-ecommerce'
import { getPayload } from 'payload'

const payload = await getPayload({ config }) // your Payload instance, in server code
const ecommerce = getEcommerce(payload)

const cart = await ecommerce.cart.addToCart({
  sessionId, // a random id you keep in a cookie for a guest
  productId, // the id of a document in the plugin's products collection
  quantity: 2,
  variant: 'Large', // the name of one of the product's variants
})
const order = await ecommerce.orders.createOrderFromCart({
  cartId: cart.id,
  orderData: {
    shippingAddress, // { firstName, lastName, address1, city, country }
    shipping: 5, // the amount you calculated, in the same unit as your prices
  },
})
// order.total is computed by the plugin. The stock of the product, or of the variant
// when it has a stock number of its own, is reduced by 2.
```

**v0.x**: minor versions may contain breaking changes until 1.0. See [UPGRADING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/UPGRADING.md) and the [changelog](https://github.com/xtr-dev/payload-ecommerce/blob/main/CHANGELOG.md).

## Contents

- Setup: [Requirements](#requirements) · [Quick start](#quick-start) · [Concepts](#concepts) · [Helpers](#helpers) · [Security](#security)
- Tasks: [Checkout](#checkout) · [Connecting payments](#connecting-payments) · [Guest checkout and order links](#guest-checkout-and-order-links) · [Showing products](#showing-products) · [Coupons](#coupons)
- Reference: [Access control](#access-control) · [Options](#options) · [Prices, tax and totals](#prices-tax-and-totals) · [Stock](#stock) · [When an order is rejected](#when-an-order-is-rejected) · [Database support](#database-support) · [Limits and what is not included](#limits-and-what-is-not-included)
- Other pages: [collections and fields](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md) · [helpers, options and exports](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md) · [order rejections](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/order-rejections.md) · [database details](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md)

## Requirements

| Requirement | Details |
| --- | --- |
| Payload | `^3.37.0` (the only peer dependency). Developed on 3.94. CI runs the tests on 3.37.0 and 3.94.2. One optional feature, a `schedule` for the [`cartCleanupTask` option](#options), needs 3.49.0 or later |
| Node.js | `^18.20.2` or `>=20.9.0`. The package is ESM only |
| Database | `@payloadcms/db-postgres`, `@payloadcms/db-mongodb` or `@payloadcms/db-sqlite`. They differ in what happens when creating or cancelling an order fails partway. See [Database support](#database-support) |
| Your Payload config | An auth collection for the customers who sign in (`users` by default), an upload collection for product images (`media` by default) and an `editor`, because the product description is a rich text field. Without the upload collection or the editor the config fails to build (`InvalidFieldRelationship`, `MissingEditorProp`) |

The plugin has no React code and no admin components, so it needs no particular Next.js or React version and no `generate:importmap` run. It reads no environment variables. Its dependency `@xtr-dev/payload-tx` reads one, which silences a startup warning (see [Database support](#database-support)).

## Quick start

### 1. Install

```bash
pnpm add @xtr-dev/payload-ecommerce
```

### 2. Add the plugin and say who the shop admin is

A shop admin is a user who may manage products, coupons and every order and cart. The plugin's collections are [closed to everyone else](#access-control) apart from what a customer needs, so you have to say who the shop admins are. This config keeps customers and shop admins in one `users` collection and tells them apart with a `role` field:

```typescript
// payload.config.ts
import type { CollectionConfig, PayloadRequest } from 'payload'
import { payloadEcommerce } from '@xtr-dev/payload-ecommerce'
import { buildConfig } from 'payload'

const isShopAdmin = ({ req }: { req: PayloadRequest }) => req.user?.role === 'admin'

const Users: CollectionConfig = {
  slug: 'users',
  auth: true,
  // Customers sign in to this collection too, and must not get into the admin panel.
  access: { admin: isShopAdmin },
  fields: [
    {
      name: 'role', type: 'select', options: ['admin', 'customer'], defaultValue: 'customer', required: true,
      // Without this, a customer could make themselves a shop admin through the REST API.
      access: { create: isShopAdmin, update: isShopAdmin },
    },
  ],
}

export default buildConfig({
  collections: [Users], // and your media collection
  plugins: [payloadEcommerce({ isAdmin: isShopAdmin })],
  // ...your db, editor and secret
})
```

- The field access lets only a shop admin set `role`, so step 4 creates the first shop admin from a script, where Payload's Local API bypasses access control.
- Payload's own default lets every signed-in user read and change all documents of a collection that has no `access` rules. That includes `users` and your media collection, so give them `access` rules before customers can register.
- Without the `isAdmin` option, a shop admin is a user whose `role` is `'admin'` or whose `roles` array contains `'admin'`. A `users` collection with neither field then has no shop admins, and nobody can create a product in the admin panel.
- If no customer ever gets an account in `users` (guest checkout only), you can leave the `role` field out and pass `isAdmin: ({ req }) => req.user?.collection === 'users'`. Everyone who can sign in to `users` is then a shop admin.

### 3. Update the database schema and the types

- **Postgres and SQLite**: the plugin adds tables. In development Payload pushes the schema on start. For a database you manage with migrations, run `payload migrate:create` and `payload migrate`. Do the same after upgrading the plugin, because a release can add fields.
- **MongoDB**: nothing to do.
- Run `payload generate:types` so that the helpers return your generated `Product`, `Cart`, `Order` and `Coupon` types.

On SQLite, and on MongoDB without a replica set, the plugin logs one warning at startup that writes spanning several documents are not atomic. Orders work, but a cancellation that fails partway can leave part of the order's stock unreleased. See [Database support](#database-support).

### 4. Create a shop admin and a product, and order the product

Save this as `scripts/demo.ts` and run it once with `pnpm payload run scripts/demo.ts`, which loads your Payload config and environment first.

```typescript
// scripts/demo.ts
import config from '@payload-config'
import { getEcommerce } from '@xtr-dev/payload-ecommerce'
import { randomUUID } from 'crypto'
import { getPayload } from 'payload'

const payload = await getPayload({ config })
const ecommerce = getEcommerce(payload)

const admin = { email: 'admin@example.com', password: 'replace-this-password', role: 'admin' }
await payload.create({ collection: 'users', data: admin })

const product = await payload.create({
  collection: 'products',
  data: {
    title: 'Blue Shirt',
    price: 25, // 25.00. Amounts are plain numbers in one unit that you choose, see Concepts
    status: 'active', // the default is 'draft', and only active products can be ordered
    inventory: { trackQuantity: true, quantity: 10 }, // 10 units, shared by both variants below
    variants: [{ name: 'Medium' }, { name: 'Large', price: 27 }],
  },
})

// A guest cart. For a signed-in customer pass `userId` in place of `sessionId`.
const cart = await ecommerce.cart.addToCart({ sessionId: randomUUID(), productId: product.id, quantity: 2, variant: 'Large' })
console.log(cart.subtotal) // 54: two units at the Large variant's price of 27

const order = await ecommerce.orders.createOrderFromCart({
  cartId: cart.id,
  orderData: {
    customerEmail: 'ada@example.com',
    // Every order needs a shipping address, also for digital goods. These five fields are required. All are free text.
    shippingAddress: { firstName: 'Ada', lastName: 'Lovelace', address1: '1 Main Street', city: 'Amsterdam', country: 'NL' },
    shipping: 5,
  },
})
console.log(order.orderNumber) // 'ORD-1797001548698-790': a timestamp and three random digits
console.log(order.total) // 59: subtotal 54 − discount 0 + tax 0 + shipping 5
console.log(order.status, order.paymentStatus) // 'pending' 'pending'
```

The order was priced from the product on the server. A cart stores no prices: its `subtotal` is recomputed from the products on every save. The product's `inventory.quantity` went from 10 to 8 when the order was created, before any payment. The cart still exists and is empty. Sign in to the admin panel as `admin@example.com` to see the order under Orders, and change the password there.

When the order cannot be created (not enough stock, an invalid coupon, a product that is no longer `active`), `createOrderFromCart` throws and the cart keeps its contents. See [When an order is rejected](#when-an-order-is-rejected). [Checkout](#checkout) shows the same calls behind routes that a browser can use, and [Connecting payments](#connecting-payments) how to mark the order paid.

## Concepts

- **Customer, guest, shop admin.** A customer is whoever shops. A signed-in customer is a user of the auth collection named by the `userCollection` option (default `users`). A guest is a customer who is not signed in. A shop admin is a user for whom the `isAdmin` option returns `true`.
- **Line.** One entry of the `items` array of a cart or an order: a product, a quantity and optionally a variant. A cart holds one line per product and variant.
- **Variant.** One row of a product's `variants` array: `{ name, sku?, price?, inventory? }`. A line names a variant by its `name`, matched exactly. A variant without a `price` costs the product's `price`. A variant without an `inventory` number draws from the product's `inventory.quantity`. There are no option dimensions such as size and colour.
- **Money.** Amounts are plain numbers, and there is no currency field. Use major units (`19.99`) or integer minor units (`1999` cents), and the same one for prices, shipping, tax and discounts. See [Prices, tax and totals](#prices-tax-and-totals).
- **Guest session.** A cart belongs to a signed-in customer (`userId`) or to a guest session (`sessionId`). You create the `sessionId`, keep it in a cookie and pass it to the helpers. The plugin sets and reads no cookies.
- **Order status and payment status.** An order's `status` is `pending`, `processing`, `shipped`, `delivered`, `cancelled` or `refunded`. Stock and coupon use follow it: `cancelled` and `refunded` release them. Its `paymentStatus` is `pending`, `paid`, `failed` or `refunded`. That one is yours to set, and the plugin never reads or changes it. Both start as `pending`.
- **Access token.** Every order gets a random `accessToken` when it is created. Whoever presents it can read that order without signing in, which is how a guest gets back to their order. `createOrderFromCart` returns it so that you can put it in the order link of the customer who placed the order. Show it to nobody else. See [Guest checkout and order links](#guest-checkout-and-order-links).
- **Rejected.** The plugin rejects an order or a cart line it cannot accept, for example for a product that is out of stock: the call throws an `OrderRejectedError` and nothing is saved. See [When an order is rejected](#when-an-order-is-rejected).
- **Collection extender.** A function, passed in the `collections` option, that receives one of the plugin's collections and returns the collection to use. It is how you add fields, Payload collection hooks or your own `access` rules: `products: (base) => ({ ...base, fields: [...base.fields, { name: 'brand', type: 'text' }] })`. See [Extending and renaming collections](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md#extending-and-renaming-collections).

### Helpers

`getEcommerce(payload, options?)` returns the helpers below. It is a plain function for server code, and a call is cheap. The second argument is `{ overrideAccess?, user?, req? }`:

- By default (`overrideAccess: true`) the helpers bypass the collections' access rules. A guest checkout needs that, because no access rule can identify a guest.
- With `{ overrideAccess: false, user }` the helpers read carts, orders and products and change carts and order statuses as that user, under the [access rules](#access-control). `{ overrideAccess: false, req }` uses the user of that request.
- A `req` also makes every call join that request's database transaction.

| Helper | What it does |
| --- | --- |
| `cart.addToCart({ productId, quantity, variant?, userId?, sessionId? })` | Adds a line to the customer's cart, or adds to the quantity of the line when the cart has it. Creates the cart when there is none |
| `cart.getCart(userId?, sessionId?)` | The customer's cart, or `null`. The arguments are positional: `getCart(userId)` or `getCart(undefined, sessionId)` |
| `cart.updateCartItem({ cartId, productId, quantity, variant?, owner? })` | Sets the quantity of a line. 0 removes the line |
| `cart.removeFromCart({ cartId, productId, variant?, owner? })` | Removes a line |
| `cart.clearCart(cartId, owner?)` | Removes every line |
| `cart.deleteExpiredCarts()` | Deletes the carts that were last changed more than 30 days ago |
| `orders.createOrderFromCart({ cartId, orderData, owner? })` | Creates an order from the cart's lines, takes the stock, counts the coupon use and empties the cart |
| `orders.getOrder(orderId)` | The order. Throws Payload's `NotFound` when there is none |
| `orders.getOrderByToken({ orderNumber, token })` | The order when `token` is its access token, otherwise `null`. Takes `orderId` in place of `orderNumber` |
| `orders.getUserOrders(userId)` | The customer's 10 newest orders |
| `orders.updateOrderStatus({ orderId, status, trackingNumber?, trackingUrl? })` | Sets the `status`, the same as a `payload.update`, and returns the order as the other order helpers do |
| `orders.calculateTotal({ subtotal, discount, tax, shipping })` | The total an order with these amounts gets, to show before the order exists |
| `coupons.validateCoupon({ code, cartTotal, userId?, productIds?, categoryIds? })` | Checks a coupon code for a cart without using it. See [Coupons](#coupons) |
| `coupons.findCouponByCode(code)` | The coupon, or `null` |
| `coupons.incrementCouponUsage(id)`, `coupons.decrementCouponUsage(id)` | Count or release a coupon use that is not an order's. Orders do this themselves |
| `products.getProducts({ category?, search?, minPrice?, maxPrice?, limit?, page? })` | A page of `active` products. See [Showing products](#showing-products) |
| `products.getProduct(id)` | One product by id, whatever its status |
| `products.checkInventory(productId, quantity, variant?)` | `{ available, quantity }`: whether that many units are in stock, and how many are |
| `products.reduceInventory(productId, quantity, variant?)`, `products.restoreInventory(productId, quantity, variant?)` | Take units out of stock or put them back, for stock movements that are not orders |

`owner` is `{ userId }` or `{ sessionId }`. With it, a helper rejects a cart that belongs to someone else. Every order helper returns the order with customer-facing fields only: `user` and `coupon` are ids, and each line's `product` is `{ id, title, slug, sku, images }`. Arguments, return values and errors are in the [helpers reference](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md).

## Security

Read this before you connect the helpers to a browser. [Checkout](#checkout) applies every rule below in one example.

- **The helpers do not check whose cart or order an id is.** They act on whatever `cartId`, `orderId`, `userId` or `sessionId` they get. Ids are sequential numbers on Postgres and SQLite, so a `cartId` taken from a request body lets a customer change someone else's cart. Find the cart with `getCart` from the signed-in user or from your own session cookie. Where a cart id does come from a request, pass `owner`.
- **A guest `sessionId` is the only key to a guest cart.** Make it an unguessable random value, such as `crypto.randomUUID()`, and keep it in an `httpOnly` cookie.
- **Build `orderData` in server code.** `createOrderFromCart` prices the lines from the products and computes the subtotal itself. It stores `tax`, `shipping`, `discount`, `status` and `paymentStatus` as given, so values copied from a request body let a customer order with free shipping or as `paid`. Passing `overrideAccess: false` does not change this: the order is still created with full access.
- **Pick the fields you send to a browser.** An order from an order helper is safe to send to the customer who placed it. A cart from a cart helper contains whole product documents, stock numbers included, and the result of `validateCoupon` contains the whole coupon.
- **A line without a variant is accepted, also for a product that has variants.** It is priced at the product's `price` and draws from the product's stock. A signed-in customer can save such a line to their own cart through Payload's REST API, so a check in your own route does not cover it. Give the product a `price` you are willing to sell at, or reject those lines in a Payload `beforeChange` hook that you add to the carts collection with a collection extender.
- **Quantities can be fractions.** The carts collection only requires a quantity of at least 1, so `1.5` is accepted. Check for a whole number before you call `addToCart` or `updateCartItem`.
- **Keep order creation closed.** The access rules let only shop admins create orders through REST or GraphQL, because the caller of a create decides the prices. Keep it that way if you change the rules.
- **The default `isAdmin` looks at `role` only.** It accepts a user of any auth collection whose `role` is `'admin'`, not only of `userCollection`, and it relies on field access such as the one in the [quick start](#2-add-the-plugin-and-say-who-the-shop-admin-is) to keep customers from setting the field.

## Checkout

Two Next.js route handlers for a guest storefront. The first adds a product to the cart and sets the session cookie:

```typescript
// app/api/cart/route.ts
import config from '@payload-config'
import { getEcommerce, getOrderRejection, getRelationshipId } from '@xtr-dev/payload-ecommerce'
import { randomUUID } from 'crypto'
import { type NextRequest, NextResponse } from 'next/server'
import { getPayload } from 'payload'

export async function POST(request: NextRequest) {
  const { productId, quantity, variant } = await request.json()
  const isId = typeof productId === 'string' || typeof productId === 'number'
  const isVariant = variant === undefined || typeof variant === 'string'
  // The carts collection accepts fractions, so whole numbers are checked here.
  const isQuantity = Number.isInteger(quantity) && quantity >= 1
  if (!isId || !isVariant || !isQuantity) return NextResponse.json({ error: 'Invalid request' }, { status: 400 })

  const payload = await getPayload({ config })
  // addToCart does not check that the product exists. The lookup gives null for an unknown
  // id, and throws for an id that is not valid on your database.
  const lookup = payload.findByID({ collection: 'products', id: productId, disableErrors: true })
  if (!(await lookup.catch(() => null))) return NextResponse.json({ error: 'This product is not available' }, { status: 400 })

  // The guest session: a random id in a cookie that scripts in the page cannot read.
  const sessionId = request.cookies.get('cart-session')?.value ?? randomUUID()

  let cart
  try {
    cart = await getEcommerce(payload).cart.addToCart({ sessionId, productId, quantity, variant })
  } catch (error) {
    // getOrderRejection returns the reason when the plugin rejected the line (a variant the
    // product does not have, a product that is not active) and undefined for any other error.
    if (!getOrderRejection(error)) throw error
    return NextResponse.json({ error: 'This product is not available' }, { status: 400 })
  }

  // A line's `product` is the whole product document here, so only its id is sent.
  // getRelationshipId returns the id of a relationship value, whether that is a document or an id.
  const response = NextResponse.json({
    items: (cart.items ?? []).map(({ product, quantity, variant }) => ({ product: getRelationshipId(product), quantity, variant })),
    subtotal: cart.subtotal,
  })
  const thirtyDays = 60 * 60 * 24 * 30 // the lifetime of a cart
  response.cookies.set('cart-session', sessionId, { httpOnly: true, maxAge: thirtyDays, path: '/', sameSite: 'lax', secure: true })
  return response
}
```

`createOrderFromCart` does not itself prevent a second call for the same cart from creating a second order. The checkout route therefore uses a collection of your own, here called `checkout-locks`, with a unique `key`. Add it to the `collections` of your Payload config:

```typescript
// payload.config.ts
const CheckoutLocks: CollectionConfig = {
  slug: 'checkout-locks',
  // Closed to REST and GraphQL. Server code reaches it through the Local API.
  access: { create: () => false, read: () => false, update: () => false, delete: () => false },
  fields: [{ name: 'key', type: 'text', required: true, unique: true }],
}
```

The second route creates the order from the cart that belongs to the cookie:

```typescript
// app/api/checkout/route.ts
import config from '@payload-config'
import { getEcommerce, getOrderRejection } from '@xtr-dev/payload-ecommerce'
import { type NextRequest, NextResponse } from 'next/server'
import { getPayload } from 'payload'

export async function POST(request: NextRequest) {
  const { couponCode, email, shippingAddress } = await request.json()
  const isAddress = typeof shippingAddress === 'object' && shippingAddress !== null
  const isCode = couponCode === undefined || typeof couponCode === 'string'
  if (!isAddress || !isCode) return NextResponse.json({ error: 'Invalid request' }, { status: 400 })

  const payload = await getPayload({ config })
  const ecommerce = getEcommerce(payload)

  // The cart is found from the cookie. A cart id from the request body is never used.
  const sessionId = request.cookies.get('cart-session')?.value
  const cart = sessionId ? await ecommerce.cart.getCart(undefined, sessionId) : null
  if (!cart?.items?.length) return NextResponse.json({ error: 'Your cart is empty' }, { status: 400 })

  // Double-submit guard: `key` is unique in your checkout-locks collection, so a second
  // request for the same unchanged cart fails here.
  const key = `${cart.id}:${cart.updatedAt}`
  try {
    await payload.create({ collection: 'checkout-locks', data: { key } })
  } catch {
    return NextResponse.json({ error: 'This order is already being placed' }, { status: 409 })
  }

  try {
    const order = await ecommerce.orders.createOrderFromCart({
      cartId: cart.id,
      // Only the coupon code, the email and the address come from the customer. Payload
      // validates them and drops address fields the orders collection does not have.
      // Amounts and statuses are decided here.
      orderData: { couponCode, customerEmail: email, shipping: 5, shippingAddress },
    })
    // The access token goes to the customer who placed the order, for their order link.
    const { accessToken, orderNumber, total } = order
    return NextResponse.json({ accessToken, orderNumber, total })
  } catch (error) {
    // A validation error means that no order was created, so the customer may try again.
    if ((error as Error).name !== 'ValidationError') throw error
    await payload.delete({ collection: 'checkout-locks', where: { key: { equals: key } } })
    // A rejection has a reason, such as 'out_of_stock' or 'expired'. Any other validation
    // error is an address field or an email address that is missing or malformed.
    const reason = getOrderRejection(error)?.reason ?? 'invalid_order'
    return NextResponse.json({ error: `Order rejected: ${reason}` }, { status: 400 })
  }
}
```

Of three checkout requests sent at the same moment, one gets the order and two get status 409. When the order is created and emptying the cart then fails, the route answers 500 and the lock stays, so a retry gets 409 and not a second order. [Double submits and a failed cart update](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#double-submits-and-a-failed-cart-update) says how to recover from that, and when a database transaction can undo the order instead. Locks are never deleted after a successful order, so delete old ones from a scheduled job.

For a signed-in customer, take the user from `payload.auth({ headers: request.headers })`, pass `userId: user.id` to `addToCart` and call `getCart(user.id)`.

## Connecting payments

The plugin stores `paymentStatus`, `paymentMethod` (free text) and `paymentId` (free text, for your payment provider's transaction id) on an order and never sets them itself. Update the order with the Local API. A typical flow:

1. **Checkout.** Call `createOrderFromCart`. The order's `status` and `paymentStatus` are both `pending`, and the order holds its stock and coupon use from this moment.
2. **Start the payment** for `order.total` with your payment provider. Take the amount from the order, not from the browser. Put the order's id in the payment's metadata and store the provider's id on the order as `paymentId`.
3. **Webhook.** In the route your payment provider calls, verify the provider's signature and read the order id from the metadata. Then update the order. This is also the place to send the confirmation email, or to queue a job that sends it.

   ```typescript
   // `orderId` and `paid` come from the webhook's verified payload.
   const order = await payload.findByID({ collection: 'orders', id: orderId, depth: 0 })

   if (paid && order.status === 'cancelled') {
     // Paid after step 4 cancelled the order. Its stock is released, so record the payment and refund it.
     await payload.update({ collection: 'orders', id: orderId, data: { paymentStatus: 'paid' } })
   } else if (paid) {
     await payload.update({ collection: 'orders', id: orderId, data: { paymentStatus: 'paid', status: 'processing' } })
   } else {
     // Failed or expired. Setting `status` to cancelled is what releases the stock and the coupon use.
     await payload.update({ collection: 'orders', id: orderId, data: { paymentStatus: 'failed', status: 'cancelled' } })
   }
   ```

4. **Abandoned orders.** A customer who closes the payment page leaves a `pending` order that keeps its stock. Nothing expires such orders. Cancel them from your own scheduled job:

   ```typescript
   const cutoff = new Date(Date.now() - 60 * 60 * 1000).toISOString() // older than one hour
   const where = { status: { equals: 'pending' }, paymentStatus: { equals: 'pending' }, createdAt: { less_than: cutoff } }
   const { docs } = await payload.find({ collection: 'orders', depth: 0, limit: 100, where })
   for (const order of docs) {
     await payload.update({ collection: 'orders', id: order.id, data: { status: 'cancelled' } })
   }
   ```

> **Stock and coupon use follow `status`, never `paymentStatus`.** Setting `status` to `cancelled` or `refunded` releases them, once. Setting only `paymentStatus` to `failed` or `refunded` releases nothing.

**A payment for an order that is already cancelled.** The plugin does not stop you from setting a cancelled order back to `processing`, but it does not take the stock or count the coupon use again, so that order would hold nothing. That is why the webhook above checks `status` first. Refund the payment, or create a new order for the same lines with `payload.create`, which checks and takes the stock again and is rejected when the stock is gone.

The demo in this repository wires this up with [@xtr-dev/payload-billing](https://github.com/xtr-dev/payload-billing): a Payload collection hook on the payments collection in [`dev/payload.config.ts`](https://github.com/xtr-dev/payload-ecommerce/blob/main/dev/payload.config.ts) copies the payment status to the order.

## Guest checkout and order links

An order created from a guest cart has no `user`. Pass `customerEmail` in `orderData` so that you can reach the customer. Guest carts and guest orders cannot be read through REST or GraphQL except by a shop admin, so a guest gets back to their order with its [access token](#concepts). Put the token in the link you give the customer, and look the order up with it:

```typescript
import { notFound, redirect } from 'next/navigation'

// After checkout, with the values the checkout route returned:
redirect(`/orders/${orderNumber}?token=${accessToken}`)

// On the order page, with both values straight from the URL:
const order = await ecommerce.orders.getOrderByToken({ orderNumber, token })
if (!order) notFound()
```

`getOrderByToken` returns `null` for a wrong token and for an order that does not exist alike, so order numbers cannot be probed. Whoever has the link can see the order, and the plugin does not expire or rotate tokens. [Order access tokens](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#order-access-tokens) lists where the token can and cannot be read.

## Showing products

Everyone can read products with status `active` through Payload's REST and GraphQL API, for example `GET /api/products?where[slug][equals]=blue-shirt`. Draft and archived products are returned to shop admins only.

In server code, `ecommerce.products.getProducts()` returns a page of `active` products, optionally filtered by `category` (a category's id), `search`, `minPrice` and `maxPrice`. Your own `payload.find({ collection: 'products' })` calls bypass access control like every Local API call, so add `where: { status: { equals: 'active' } }` or pass `overrideAccess: false`. A product document contains its stock numbers. Categories have a `name`, a `slug` and an optional `parent`, and serve to group products and to restrict coupons.

## Access control

The plugin sets access rules on its collections. They apply to REST, GraphQL, the admin panel and Local API calls made with `overrideAccess: false`.

| Collection | Everyone | Signed-in customer | Shop admin |
| --- | --- | --- | --- |
| products | read `active` products | same | read and write all |
| categories | read | same | read and write all |
| coupons | nothing | nothing | read and write all |
| orders | nothing | read their own (`user` is them) | read and write all |
| carts | nothing | read, create and update their own (`user` is them) | read and write all |

- Guest carts (`sessionId`) and guest orders belong to nobody the API can identify. Only shop admins and server code reach them.
- A signed-in customer can create and update their own cart through REST or GraphQL. A line has no price field and the cart's `subtotal` is recomputed on every save, so prices cannot be set this way. Only a shop admin can change a cart's `user` and `sessionId` after it is created, and a customer cannot create a cart with a `sessionId`.
- Customers cannot list or read coupons. Check a code on the server with `validateCoupon`. A coupon's `usageCount` is counted by the plugin and cannot be changed through the admin panel, REST or GraphQL.

The `isAdmin` option decides who is a shop admin, as in [step 2 of the quick start](#2-add-the-plugin-and-say-who-the-shop-admin-is). When shop admins have an auth collection of their own, pass `isAdmin: ({ req }) => req.user?.collection === 'admins'`. To change a rule, set `access` in a [collection extender](#concepts).

## Options

Every option is optional. The options type is exported as `PayloadEcommerceConfig`.

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `isAdmin` | `({ req }) => boolean \| Promise<boolean>` | `role === 'admin'` or `roles` includes `'admin'` | Who is a shop admin |
| `userCollection` | `string` | `'users'` | The auth collection that the `user` field of orders and carts relates to. Its users are the signed-in customers |
| `mediaCollection` | `string` | `'media'` | The upload collection that product `images` relate to |
| `collections.products`, `.categories`, `.orders`, `.carts`, `.coupons` | `string \| CollectionExtender` | `'products'`, `'categories'`, `'orders'`, `'carts'`, `'coupons'` | A string renames the collection, a function is a [collection extender](#concepts). The helpers follow a rename. Your own calls, such as `payload.update({ collection: 'orders' })`, have to use the new slug |
| `roundMoney` | `(amount: number) => number` | two decimals | Rounds every amount the plugin calculates. Pass `Math.round` for prices in integer cents |
| `hooks.calculateTax` | `(orderData) => number \| Promise<number>` | none | Returns the tax of an order. See [Prices, tax and totals](#prices-tax-and-totals) |
| `hooks.beforeCreateOrder` | `(order) => Promise<order>` | none | Receives the data of a new order, with the fields of the orders collection, before its total is computed. Returns the data to save, for example with a handling fee added to `shipping`. A throw fails the create before anything is written |
| `hooks.afterCreateOrder` | `(order) => Promise<void>` | none | Runs after the order's stock was taken and its coupon use counted. A throw undoes the create: no order is stored, and the stock and the coupon use are released. Do not send emails here |
| `cartCleanupTask` | `boolean \| { schedule: { cron: string; queue: string }[] }` | `false` | A cart expires 30 days after its last change and is then ignored by the helpers, but stays in the database. This option registers a Payload jobs task that deletes expired carts. See [Cart expiry and cleanup](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#cart-expiry-and-cleanup) |
| `disabled` | `boolean` | `false` | Keeps the collections and their access rules and removes the plugin's behaviour, to switch the shop off without a schema change. See [the `disabled` option](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md#the-disabled-option) |

The three `hooks` options are functions of this plugin, not Payload hooks. `beforeCreateOrder` and `afterCreateOrder` run for every order that is created, also through the admin panel, and receive no `req`: get the Payload instance with `getPayload({ config })`. See [Order hooks](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#order-hooks).

## Prices, tax and totals

- **Unit price.** The exported `resolveUnitPrice(product, variant?)` returns what one unit costs: the variant's own price when it has one, else `product.price`. A variant price of `0` is a real price. The cart subtotal and `createOrderFromCart` use this function, and it has no server-only imports, so use it wherever your storefront shows a line price.
- **Rounding.** The plugin rounds what it calculates with the `roundMoney` option: cart subtotals, line totals, coupon discounts, the result of `calculateTax` and order totals. The default rounds to two decimals, which suits major units. For integer cents pass `roundMoney: Math.round`, so that 10% of 1995 is 200 and not 199.5. Amounts you pass in (prices, `shipping`, a manual `discount`) are stored as given.
- **Total.** `total = subtotal − discount + tax + shipping`, computed when an order is saved. A `total` passed by the caller is ignored. A `discount` larger than the subtotal is lowered to the subtotal, so tax and shipping are still charged on a fully discounted order.
- **Tax.** Tax is an amount added on top of the subtotal. Without the `hooks.calculateTax` option it is the `tax` your server code passes in `orderData`, or 0. With the option, the plugin calls your function for every new order and stores the amount it returns. The function receives `{ items, subtotal, discount, shipping, shippingAddress, billingAddress }`, and when it throws, the order is not created. [Tax calculation](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#tax-calculation) has an example. For prices that already include VAT, leave the option out and work out the VAT portion for display yourself.

## Coupons

A coupon has a `code`, a `type` (`percentage`, `fixed` or `freeShipping`) and a `value`: the percentage, or the fixed amount. Create one in the admin panel or in server code:

```typescript
await payload.create({
  collection: 'coupons',
  data: { code: 'WELCOME10', type: 'percentage', value: 10, maxDiscount: 20, minPurchase: 50 },
})
// 10% off orders of 50 or more, at most 20 off. `{ type: 'fixed', value: 5 }` takes 5 off.
```

A coupon is applied when an order is created with it: pass the code the customer typed as `orderData.couponCode`. The plugin checks the coupon's status and dates, its usage limits, the minimum purchase and its product and category restrictions, and rejects the order when one fails. Otherwise it sets the order's `discount`, never to more than the subtotal, or sets `shipping` to 0 for a `freeShipping` coupon. A `discount` passed together with a coupon is ignored. The coupon's `usageCount` goes up by one, and down again when the order is cancelled or refunded. The other fields and the checks in order are under [Coupon fields](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md#coupon-fields).

To show the discount before the order exists, run the same checks with `ecommerce.coupons.validateCoupon({ code, cartTotal, userId, productIds, categoryIds })`. From a cart that `getCart` returned, pass:

- `cartTotal`: the cart's `subtotal`.
- `userId`: the id of the signed-in customer. Leave it out for a guest.
- `productIds`: the `id` of each line's `product`. `getCart` returns the lines with whole product documents.
- `categoryIds`: the ids in the `categories` of each of those products. `getRelationshipId(category)` gives the id whether the category is a document or an id.

It returns `{ valid, discount, freeShipping, reason?, coupon? }`. `reason` says why a coupon is not valid, and is one of the `coupon` reasons under [When an order is rejected](#when-an-order-is-rejected). `coupon` is the whole coupon document, which is not for the browser.

## Stock

Products with `inventory.trackQuantity` have stock, and a tracked product cannot be ordered beyond it. When an order is created with any status except `cancelled` or `refunded`, the plugin checks the stock, rejects an order that asks for more than is available, and takes the stock. When the order's `status` changes to `cancelled` or `refunded`, its stock and coupon use are released, once, also when it is cancelled twice by a double submit. The read-only order fields `inventoryReduced` and `couponUsageCounted` record what an order still holds.

## When an order is rejected

A rejected order fails with an `OrderRejectedError`, whether it was created with `createOrderFromCart`, the Local API, REST, GraphQL or the admin panel. It is a Payload `ValidationError` (HTTP status 400) whose `message` is the reason in English. `getOrderRejection(error)` returns the reason as data, or `undefined` for any other error, such as a missing address field or a database error:

| `type` | `reason` | Also on the object |
| --- | --- | --- |
| `stock` | `out_of_stock` | `product`, `variant?`, `requested`, `available?` |
| `line` | `unknown_variant`, `product_unavailable` (the product is not `active`) | `product`, `variant?` |
| `coupon` | `not_found`, `inactive`, `not_yet_valid`, `expired`, `usage_limit`, `customer_required`, `customer_limit`, `min_purchase`, `not_applicable` | `minPurchase?` |
| `amount` | `subtotal_mismatch`: your server code passed an `orderData.subtotal` that differs from the cart's lines. Leave `subtotal` out | `expected`, `received` |

A cart rejects a new line with the same error when the product does not have the variant named or is not `active`, so `getOrderRejection` reads it from a failed `addToCart` too. A line that is already in a cart is not checked again until `createOrderFromCart`, which then rejects the order until the line is removed. Every field is described in [Order rejections](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/order-rejections.md).

## Database support

Taking stock, releasing it and counting a coupon use are each one conditional database statement, so two orders placed at the same moment for the last unit cannot both succeed. The plugin's tests assert this on the adapters below, on Payload 3.37 and 3.94.

| Adapter | Atomic stock and coupon statements | Transactions | When creating or cancelling an order fails partway |
| --- | --- | --- | --- |
| `@payloadcms/db-postgres` | Yes | Yes | Everything is rolled back |
| `@payloadcms/db-mongodb`, replica set named in the connection URL | Yes | Yes | Everything is rolled back |
| `@payloadcms/db-mongodb` without a replica set | Yes | No | The plugin undoes a failed create itself. A failed cancellation can leave part of the stock unreleased |
| `@payloadcms/db-sqlite` | Yes | No, unless the adapter is given `transactionOptions` | The same as MongoDB without a replica set |
| Other adapters, such as Vercel Postgres and D1 | Not tested | Not tested | |

On an adapter that is not in the table, or when the stock or usage field has a custom `dbName`, the plugin can fall back to reading a number and writing it back, which can oversell under simultaneous orders. It then logs a warning that starts with `[payload-ecommerce] No atomic`. On a database without transactions the plugin logs one warning at startup. Setting the environment variable `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING` to `true` silences it. The variable is read by `@xtr-dev/payload-tx`, not by this plugin. [Database details](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md) covers both, MongoDB's write conflicts under simultaneous orders, and how to repair a cancellation that failed partway.

## Compared with `@payloadcms/plugin-ecommerce`

Payload's own plugin differs in three ways, according to its documentation and its package at version 3.96.0:

- It includes payment adapters (Stripe), a React provider with hooks, and multiple currencies. This plugin has none of those and no React dependency.
- It creates the order and reduces stock when a payment is confirmed, and its documentation mentions no coupons and says it does not handle taxes. This plugin creates the order before the payment, takes stock at that moment, and has coupons and a `calculateTax` option.
- It requires the exact Payload version it is released with (`"payload": "3.96.0"`). This plugin accepts Payload `^3.37.0`.

## Limits and what is not included

Behaviour to plan for:

- **Nothing prevents a double checkout** unless you guard it, as the [checkout route](#checkout) does.
- **Unpaid orders keep their stock** until you cancel them. See [Connecting payments](#connecting-payments).
- **`addToCart` does not check stock.** A cart can hold more units than are in stock, and the order is then rejected.
- **`addToCart` does not check that the product exists.** With the id of no product, the call fails with a database error on Postgres and SQLite and the cart loses the lines it had. On MongoDB the line is saved, and `createOrderFromCart` then throws `Product not found`. Look the product up first, as the [cart route](#checkout) does.
- **Cart prices are not frozen.** The order is priced from the products at the moment it is created, which can differ from the subtotal the customer last saw.
- **Changing the lines or the coupon of an existing order does not adjust stock, coupon use or discount.** The admin panel allows it. Cancel the order and create a new one instead.
- **`getUserOrders` returns the 10 newest orders** and has no paging arguments. The [helpers reference](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#order-helpers) shows the `payload.find` call for the next page.
- **No helper merges a guest cart into a customer's cart at sign-in.** Read the guest cart and add its lines to the customer's cart yourself.

Not included:

- Payments and emails. Send emails from your payment webhook or from a queued job.
- Shipping rates. Pass the `shipping` amount you calculated.
- Custom endpoints for carts and checkout, and React hooks or components.
- A currency field, multiple currencies, tax-inclusive prices and tax rates.
- Partial refunds and partial cancellations. Releasing stock is for the whole order.
- Low-stock alerts, backorders and stock reservations with a time limit.
- Localized product fields. Add `localized: true` with a collection extender.

## Demo, contributing and license

The [`dev` directory](https://github.com/xtr-dev/payload-ecommerce/tree/main/dev) holds a Next.js storefront built on the plugin, with payments through @xtr-dev/payload-billing's test provider. Clone the repository and run `pnpm install` and `pnpm dev` to try it. It is not a reference for the [Security](#security) rules: its cart routes send whole cart documents, with full product documents, to the browser. Start from the routes under [Checkout](#checkout).

Development setup and tests are in [CONTRIBUTING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/CONTRIBUTING.md), upgrade notes in [UPGRADING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/UPGRADING.md), and issues go to [GitHub](https://github.com/xtr-dev/payload-ecommerce/issues).

MIT © [xtr.dev](https://github.com/xtr-dev)
