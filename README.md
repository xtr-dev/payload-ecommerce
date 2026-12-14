# Payload eCommerce

<p align="center">
  <img src="https://raw.githubusercontent.com/xtr-dev/payload-ecommerce/main/.github/assets/logo.svg" width="96" height="96" alt="">
</p>
<p align="center">
  <a href="https://www.npmjs.com/package/@xtr-dev/payload-ecommerce"><img src="https://img.shields.io/npm/v/@xtr-dev/payload-ecommerce" alt="npm version"></a>
  <a href="https://github.com/xtr-dev/payload-ecommerce/actions/workflows/ci.yml"><img src="https://github.com/xtr-dev/payload-ecommerce/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status"></a>
  <a href="https://payloadcms.com"><img src="https://img.shields.io/npm/dependency-version/@xtr-dev/payload-ecommerce/peer/payload" alt="Supported Payload versions"></a>
  <a href="https://github.com/xtr-dev/payload-ecommerce/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/@xtr-dev/payload-ecommerce" alt="License"></a>
  <a href="https://plugins.xtr.dev/ecommerce/"><img src="https://img.shields.io/badge/docs-plugins.xtr.dev-informational" alt="Documentation"></a>
</p>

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
    customerEmail, // optional, but a guest order has no other way to reach the customer
    shippingAddress, // { firstName, lastName, address1, city, country }
    shipping: 5, // the amount you calculated, in the same unit as your prices
  },
})
// order.total is computed by the plugin. The stock of the product, or of the variant
// when it has a stock number of its own, is reduced by 2.
```

**v0.x**: minor versions may contain breaking changes until 1.0. See [UPGRADING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/UPGRADING.md) and the [changelog](https://github.com/xtr-dev/payload-ecommerce/blob/main/CHANGELOG.md).

## Live demo

[Kiln](https://kiln.xtr.dev/) is a demo site for a made-up ceramics studio, built on Payload with this plugin and five other xtr-dev plugins. Its shop on [/shop](https://kiln.xtr.dev/shop) uses this plugin for products, categories, search, the cart, discount codes, stock and orders, with payment through [@xtr-dev/payload-billing](https://github.com/xtr-dev/payload-billing). Guests can order without an account. The codes `WELCOME10`, `FREESHIP` and `STUDIO5` work at checkout. [/showcase#ecommerce](https://kiln.xtr.dev/showcase#ecommerce) shows how it is wired, and the plugin is configured in [`src/plugins/ecommerce.ts`](https://github.com/xtr-dev/payload-showcase/blob/main/src/plugins/ecommerce.ts).

## Contents

- Setup: [Live demo](#live-demo) · [Requirements](#requirements) · [Quick start](#quick-start) · [Concepts](#concepts) · [Helpers](#helpers) · [Security](#security)
- Tasks: [Checkout](#checkout) · [Connecting payments](#connecting-payments) · [Guest checkout and order links](#guest-checkout-and-order-links) · [Showing products](#showing-products) · [Coupons](#coupons)
- Reference: [Access control](#access-control) · [Options](#options) · [Prices, tax and totals](#prices-tax-and-totals) · [Quantities](#quantities) · [Stock](#stock) · [When an order is rejected](#when-an-order-is-rejected) · [Database support](#database-support) · [Limits and what is not included](#limits-and-what-is-not-included) · [Compared with `@payloadcms/plugin-ecommerce`](#compared-with-payloadcmsplugin-ecommerce) · [Demo, contributing and license](#demo-contributing-and-license)
- Other pages: [collections and fields](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md) · [helpers, options and exports](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md) · [order rejections](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/order-rejections.md) · [database details](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md)

## Requirements

| Requirement | Details |
| --- | --- |
| Payload | `^3.37.0` (the only peer dependency). Developed on 3.94. CI runs the tests on 3.37.0 and 3.94.2. One optional feature, a `schedule` for the [`cartCleanupTask` option](#options), needs 3.49.0 or later |
| Node.js | `^22.23.5`, `^24.22.3` or `>=26.13.1`. The package is ESM only |
| Database | `@payloadcms/db-postgres`, `@payloadcms/db-mongodb` or `@payloadcms/db-sqlite`. They differ in what happens when creating or cancelling an order fails partway. See [Database support](#database-support) |
| Your Payload config | An auth collection for the customers who sign in (`users` by default), an upload collection for product images (`media` by default) and an `editor`, because the product description is a rich text field. Without the upload collection or the editor the config fails to build (`InvalidFieldRelationship`, `MissingEditorProp`) |

The plugin has no React code and no admin components, so it needs no particular Next.js or React version and no `generate:importmap` run. It reads no environment variables. Its dependency `@xtr-dev/payload-tx` reads one, `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING`, which silences a startup warning (see [Database support](#database-support)).

## Quick start

### 1. Install

```bash
pnpm add @xtr-dev/payload-ecommerce
```

### 2. Add the plugin and say who the shop admin is

A shop admin is a user who may manage products, coupons and every order and cart. The plugin's collections are [closed to everyone else](#access-control) apart from what a customer needs, so you have to say who the shop admins are. This config keeps customers and shop admins in one `users` collection and tells them apart with a `role` field:

```typescript
// payload.config.ts
import type { Access, CollectionConfig, PayloadRequest } from 'payload'
import { payloadEcommerce } from '@xtr-dev/payload-ecommerce'
import { buildConfig } from 'payload'

const isShopAdmin = ({ req }: { req: PayloadRequest }) => req.user?.role === 'admin'
// A shop admin reaches every user, a customer only their own account.
const isSelfOrShopAdmin: Access = ({ req }) =>
  isShopAdmin({ req }) || (req.user ? { id: { equals: req.user.id } } : false)

const Users: CollectionConfig = {
  slug: 'users',
  auth: true,
  // `admin` keeps customers, who sign in to this collection too, out of the admin panel.
  access: { admin: isShopAdmin, delete: isSelfOrShopAdmin, read: isSelfOrShopAdmin, update: isSelfOrShopAdmin },
  fields: [
    {
      name: 'role', type: 'select', options: ['admin', 'customer'], defaultValue: 'customer', required: true,
      // Without this, a customer could make themselves a shop admin through the REST API.
      access: { create: isShopAdmin, update: isShopAdmin },
    },
  ],
}

// Product images: everyone sees them, shop admins manage them.
const mediaAccess = { create: isShopAdmin, delete: isShopAdmin, read: () => true, update: isShopAdmin }
const Media: CollectionConfig = { slug: 'media', upload: true, access: mediaAccess, fields: [] }

export default buildConfig({
  collections: [Users, Media],
  plugins: [payloadEcommerce({ isAdmin: isShopAdmin })],
  // ...your db, editor and secret
})
```

- The field access lets only a shop admin set `role`, so step 4 creates the first shop admin from a script, where Payload's Local API bypasses access control. Payload's create-first-user screen bypasses it too.
- Payload's own default lets every signed-in user read and change all documents of a collection that has no `access` rules, which is why `users` and `media` have rules here. Give every other collection of your own rules too. Creating a user is left at that default: a signed-in user can, a visitor cannot. Add `create: () => true` to `users` when customers sign up themselves.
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

await payload.create({
  collection: 'users',
  data: { email: 'admin@example.com', password: 'replace-this-password', role: 'admin' },
})

const product = await payload.create({
  collection: 'products',
  data: {
    title: 'Blue Shirt',
    price: 25, // 25.00. Amounts are plain numbers in one unit that you choose, see Concepts
    status: 'active', // 'draft' (the default), 'active' or 'archived'. Only active products can be ordered
    inventory: { trackQuantity: true, quantity: 10 }, // 10 units, for every variant without a stock number of its own
    // Medium costs 25 and draws from the 10 units. Large has its own price and its own stock of 3 units.
    variants: [{ name: 'Medium' }, { name: 'Large', price: 27, inventory: 3 }],
  },
})

// A guest cart. For a signed-in customer pass `userId` in place of `sessionId`.
const cart = await ecommerce.cart.addToCart({ sessionId: randomUUID(), productId: product.id, quantity: 2, variant: 'Large' })
console.log(cart.subtotal) // 54: two units at the Large variant's price of 27

const order = await ecommerce.orders.createOrderFromCart({
  cartId: cart.id,
  orderData: {
    customerEmail: 'ada@example.com', // optional. A guest order has no user, so this is how you reach the customer
    // Every order needs a shipping address, also for digital goods. These five fields are required. All are free text.
    shippingAddress: { firstName: 'Ada', lastName: 'Lovelace', address1: '1 Main Street', city: 'Amsterdam', country: 'NL' },
    shipping: 5,
  },
})
console.log(order.orderNumber) // 'ORD-1797001548698-790412': a timestamp and six random digits
console.log(order.total) // 59: subtotal 54 − discount 0 + tax 0 + shipping 5
console.log(order.status, order.paymentStatus) // 'pending' 'pending'
```

The order was priced from the product on the server. A cart stores no prices: its `subtotal` is recomputed from the products on every save. The Large variant's `inventory` went from 3 to 1 when the order was created, before any payment. The product's `inventory.quantity` is still 10, because Large has a stock number of its own. The cart still exists and is empty. Sign in to the admin panel as `admin@example.com` to see the order under Orders, and change the password there.

When the order cannot be created (not enough stock, an invalid coupon, a product that is no longer `active`), `createOrderFromCart` throws and the cart keeps its contents. See [When an order is rejected](#when-an-order-is-rejected). [Checkout](#checkout) shows the same calls behind routes that a browser can use, and [Connecting payments](#connecting-payments) how to mark the order paid.

## Concepts

- **Customer, guest, shop admin.** A customer is whoever shops. A signed-in customer is a user of the auth collection named by the `userCollection` option (default `users`). A guest is a customer who is not signed in. A shop admin is a user for whom the `isAdmin` option returns `true`.
- **Line.** One entry of the `items` array of a cart or an order: a product, a quantity and, when the product has variants, one of them. A cart holds one line per product and variant. A quantity is a whole number of at least 1, unless the shop [sells fractions](#quantities).
- **Variant.** One row of a product's `variants` array: `{ name, sku?, price?, inventory? }`. A line names a variant by its `name`, matched exactly, and a line for a product that has variants has to name one, unless the shop sets [`allowLinesWithoutVariant`](#options). A variant without a `price` costs the product's `price`. A variant's `inventory` is a number, its own stock, unlike the product's `inventory`, which is the group `{ trackQuantity, quantity }`. A variant with the number can be ordered up to that number, whether or not the product's `inventory.trackQuantity` is on, and `0` means sold out. A variant without the number follows the product: it draws from `inventory.quantity` when `trackQuantity` is on and has no limit otherwise. See [Stock](#stock). There are no option dimensions such as size and colour.
- **Money.** Amounts are plain numbers, and there is no currency field. Use major units (`19.99`) or integer minor units (`1999` cents, with the option `roundMoney: Math.round`), and the same one for prices, shipping, tax and discounts. See [Prices, tax and totals](#prices-tax-and-totals).
- **Guest session.** A cart belongs to a signed-in customer (`userId`) or to a guest session (`sessionId`). You create the `sessionId`, keep it in a cookie and pass it to the helpers. The plugin sets and reads no cookies.
- **Order status and payment status.** An order's `status` is `pending`, `processing`, `shipped`, `delivered`, `cancelled` or `refunded`. Stock and coupon use follow it: `cancelled` and `refunded` release them. Its `paymentStatus` is `pending`, `paid`, `failed` or `refunded`. That one is yours to set, and the plugin never reads or changes it. Both start as `pending`.
- **Access token.** Every order gets a random `accessToken` when it is created. Whoever presents it can read that order without signing in, which is how a guest gets back to their order. `createOrderFromCart` returns it so that you can put it in the order link of the customer who placed the order. Show it to nobody else. See [Guest checkout and order links](#guest-checkout-and-order-links).
- **Rejected.** The plugin rejects an order or a cart line it cannot accept, for example for a product that is out of stock: the call throws an `OrderRejectedError`, which is a Payload `ValidationError`, and nothing is saved. See [When an order is rejected](#when-an-order-is-rejected).
- **Collection extender.** A function, passed in the `collections` option, that receives one of the plugin's collections and returns the collection to use. It is how you add fields, Payload collection hooks or your own `access` rules: `products: (base) => ({ ...base, fields: [...base.fields, { name: 'brand', type: 'text' }] })`. See [Extending and renaming collections](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md#extending-and-renaming-collections).

## Helpers

`getEcommerce(payload, options?)` returns the helpers below. It is a plain function for server code, and a call is cheap. The second argument is `{ overrideAccess?, user?, req? }`:

- By default (`overrideAccess: true`) the helpers bypass the collections' access rules. A guest checkout needs that, because no access rule can identify a guest.
- With `{ overrideAccess: false, user }` the helpers read carts, orders and products and change carts and order statuses as that user, under the [access rules](#access-control). `{ overrideAccess: false, req }` uses the user of that request.
- A `req` also makes every call join that request's database transaction.

| Helper | What it does |
| --- | --- |
| `cart.addToCart({ productId, quantity, variant?, userId?, sessionId? })` | Adds a line to the customer's cart, or adds to the quantity of the line when the cart has it. Creates the cart when there is none. Returns the cart |
| `cart.getCart(userId?, sessionId?)` | The customer's cart, or `null`. The arguments are positional: `getCart(userId)` or `getCart(undefined, sessionId)` |
| `cart.updateCartItem({ cartId, productId, quantity, variant?, owner? })` | Sets the quantity of a line. 0 removes the line. Returns the cart |
| `cart.removeFromCart({ cartId, productId, variant?, owner? })` | Removes a line. Returns the cart |
| `cart.clearCart(cartId, owner?)` | Removes every line. Returns the cart |
| `orders.createOrderFromCart({ cartId, orderData, owner? })` | Creates an order from the cart's lines, takes the stock, counts the coupon use and empties the cart |
| `orders.getOrder(orderId)` | The order. Throws Payload's `NotFound` when there is none |
| `orders.getOrderByToken({ orderNumber, token })` | The order when `token` is its access token, otherwise `null`. Takes `orderId` in place of `orderNumber` |
| `orders.getUserOrders(userId)` | A page (`docs`) with the customer's 10 newest orders. It takes no paging arguments (see [Limits](#limits-and-what-is-not-included)) |
| `orders.updateOrderStatus({ orderId, status, trackingNumber?, trackingUrl? })` | Sets the `status`, the same as a `payload.update`, and returns the order as the other order helpers do |
| `coupons.validateCoupon({ code, cartTotal, userId?, productIds?, categoryIds? })` | Checks a coupon code for a cart without using it. Returns whether it is valid, the discount and the reason for a refusal. See [Coupons](#coupons) |
| `products.getProducts({ category?, search?, minPrice?, maxPrice?, limit?, page? })` | A page of `active` products. See [Showing products](#showing-products) |

Pass `userId` or `sessionId`, not both: with neither the cart helpers throw, and with both they look the cart up by `userId`. `owner` is `{ userId }` or `{ sessionId }`. With it, a helper throws for a cart that belongs to someone else, as it does for a cart that does not exist.

The cart helpers and `validateCoupon` return results made for the customer, built from fields picked by name:

- A cart is `{ id, items, subtotal }`. Each line is `{ id, product, variant?, quantity, unitPrice, total, availability, maxQuantity }`, with the product as `{ id, title, slug, price, image, categories, available, maxQuantity }` and the variant as `{ name, price, available, maxQuantity }`. `availability` is `available`, `insufficient_stock`, `out_of_stock`, `unavailable` or `variant_required`. `maxQuantity` is the most the customer can order now, never more than the [`maxQuantityCap` option](#stock) (10 by default). Stock numbers above that cap, the cart's `sessionId` and `user`, and fields you added to the carts or products collection are not in it. A product that is no longer `active` is reduced to `{ id, title, available: false, maxQuantity: 0 }`, where `title` is the one the cart line stored while the product was for sale.
- `validateCoupon` returns `{ valid, code, type, value?, discount, freeShipping }`, or `{ valid: false, code, reason, error, discount, freeShipping, minPurchase? }`.
- To get the stored documents from a cart helper or from `validateCoupon`, pass `{ fullDocument: true }` as the last argument: `getCart(userId, undefined, { fullDocument: true })`. Only the boolean `true` counts. The exact shapes are in the [helpers reference](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#what-the-cart-helpers-return).

Every order helper returns the order with customer-facing fields only: `user` and `coupon` are ids, `couponCode` is the code of that coupon, and each line's `product` is `{ id, title, slug, sku, images }`. The order includes its `accessToken`. The other helpers (`cart.deleteExpiredCarts`, `orders.calculateTotal`, `coupons.findCouponByCode`, `products.getProduct`, and the helpers that check, take and give back stock or coupon uses outside an order), and all arguments, return values and errors, are in the [helpers reference](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md).

## Security

Read this before you connect the helpers to a browser. [Checkout](#checkout) applies every rule below in one example.

- **The helpers do not check whose cart or order an id is.** They act on whatever `cartId`, `orderId`, `userId` or `sessionId` they get. Ids are sequential numbers on Postgres and SQLite, so a `cartId` taken from a request body lets a customer change someone else's cart. Find the cart with `getCart` from the signed-in user or from your own session cookie. Where a cart id does come from a request, pass `owner`.
- **A guest `sessionId` is the only key to a guest cart.** Make it an unguessable random value, such as `crypto.randomUUID()`, and keep it in an `httpOnly` cookie.
- **Build `orderData` in server code.** `createOrderFromCart` prices the lines from the products and computes the subtotal itself. It stores `tax`, `shipping`, `discount`, `status` and `paymentStatus` as given, so values copied from a request body let a customer order with free shipping or as `paid`. Passing `overrideAccess: false` does not change this: the order is still created with full access.
- **Know which results are made for the customer.** Three kinds of result can be sent as they are to the customer they belong to: a cart from a cart helper, the result of `validateCoupon`, and an order from an order helper. A cart or an order still has to be the customer's own, which the first rule covers. An order result includes the order's `accessToken` on purpose: it goes to the customer who placed the order and to nobody else. Everything else is a stored document, and you pick the fields you send:
  - Anything a helper returns with `fullDocument: true`: the cart with its `sessionId`, the whole `user` document and whole products, or the whole coupon with its usage count and limits. Never set the option from a request.
  - Products from `getProducts` and `getProduct`, with their stock numbers, SKUs and every field you added. An `active` product is public through REST in full anyway (see [Showing products](#showing-products)), so this matters once you close that read or pass `allowAnyStatus: true`.
  - Coupons from `findCouponByCode`, `incrementCouponUsage` and `decrementCouponUsage`.
  - Documents you read with `payload.find` and the other Local API calls.
- **A product that has variants is ordered as one of them.** A line without a variant for such a product is rejected with `{ type: 'line', reason: 'variant_required' }` wherever it enters a cart or an order: the helpers, the Local API, REST, GraphQL and the admin panel. The rejection lists the variants as `variantChoices`, so a storefront can ask the customer which one they want. A shop that also sells the product itself, at the product's `price` and from the product's stock, sets the option `allowLinesWithoutVariant: true`. See [When an order is rejected](#when-an-order-is-rejected).
- **Quantities are whole numbers.** A quantity that is not a whole number of at least 1 is rejected with `{ type: 'line', reason: 'invalid_quantity' }` wherever a cart or an order is saved: the helpers, the Local API, REST, GraphQL and the admin panel. A shop that sells by weight or length sets the option `allowFractionalQuantities: true`. See [Quantities](#quantities).
- **Keep order creation closed.** The access rules let only shop admins create orders through REST or GraphQL, because the caller of a create decides the prices. Keep it that way if you change the rules.
- **The default `isAdmin` trusts the fields `role` and `roles`.** It accepts a user of any auth collection, not only of `userCollection`, whose `role` is `'admin'` or whose `roles` array contains `'admin'`. Every auth collection that has one of these two fields needs field access on it, such as the one in the [quick start](#2-add-the-plugin-and-say-who-the-shop-admin-is), to keep customers from setting it.

## Checkout

This example has two Next.js route handlers for a guest storefront. The first adds a product to the cart and sets the session cookie:

```typescript
// app/api/cart/route.ts
import config from '@payload-config'
import { getEcommerce, getOrderRejection } from '@xtr-dev/payload-ecommerce'
import { randomUUID } from 'crypto'
import { type NextRequest, NextResponse } from 'next/server'
import { getPayload } from 'payload'

export async function POST(request: NextRequest) {
  const { productId, quantity, variant } = await request.json()
  const isId = typeof productId === 'string' || typeof productId === 'number'
  const isVariant = variant === undefined || typeof variant === 'string'
  // The plugin rejects any other quantity as well. Checking here answers before the database is read.
  const isQuantity = Number.isInteger(quantity) && quantity >= 1
  if (!isId || !isVariant || !isQuantity) return NextResponse.json({ error: 'Invalid request' }, { status: 400 })

  const payload = await getPayload({ config })
  // The guest session: a random id in a cookie that scripts in the page cannot read.
  const sessionId = request.cookies.get('cart-session')?.value ?? randomUUID()

  let cart
  try {
    cart = await getEcommerce(payload).cart.addToCart({ sessionId, productId, quantity, variant })
  } catch (error) {
    // getOrderRejection returns the reason when the plugin rejected the line (a variant the
    // product does not have, a product that does not exist or is not active, a cart that
    // is being checked out) and undefined for any other error.
    const rejection = getOrderRejection(error)
    if (!rejection) throw error
    // The product has variants and the request named none: send the variants to choose from.
    if (rejection.reason === 'variant_required') {
      return NextResponse.json({ error: 'Choose a variant', variants: rejection.variantChoices }, { status: 400 })
    }
    return NextResponse.json({ error: 'This product is not available' }, { status: 400 })
  }

  // The cart is the helper's default result: lines with picked product fields, prices and
  // availability, and no session id or stock numbers. It can go to the browser as it is.
  const response = NextResponse.json(cart)
  const thirtyDays = 60 * 60 * 24 * 30 // the lifetime of a cart
  // A `secure` cookie needs https, which a development server on http://localhost does not have.
  const secure = process.env.NODE_ENV === 'production'
  response.cookies.set('cart-session', sessionId, { httpOnly: true, maxAge: thirtyDays, path: '/', sameSite: 'lax', secure })
  return response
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
  if (!cart?.items.length) return NextResponse.json({ error: 'Your cart is empty' }, { status: 400 })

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
    // A rejection has a reason, such as 'out_of_stock' or 'expired'. Any other validation
    // error is a missing address field or a malformed email address.
    const reason = getOrderRejection(error)?.reason ?? 'invalid_order'
    // Double submit: createOrderFromCart claims the cart, so a second request for the same
    // cart gets one of these two reasons and creates no order.
    if (reason === 'checkout_in_progress' || reason === 'already_ordered') {
      return NextResponse.json({ error: 'This order is already being placed' }, { status: 409 })
    }
    return NextResponse.json({ error: `Order rejected: ${reason}` }, { status: 400 })
  }
}
```

`createOrderFromCart` claims the cart before it reads the lines, so of three checkout requests sent at the same moment, one gets the order and two get status 409. A request that is rejected for another reason gives the cart back, and the customer can try again. When the order is created and emptying the cart then fails, the order is still returned. [Double submits and a failed cart update](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#double-submits-and-a-failed-cart-update) describes the claim, how long it holds after a crash, and what a cart change during a checkout does.

For a signed-in customer the cart belongs to the user, not to a cookie. Take the user from the request, pass `userId: user.id` to `addToCart`, and in the checkout route find the cart the same way:

```typescript
const { user } = await payload.auth({ headers: request.headers })
if (!user) return NextResponse.json({ error: 'Sign in first' }, { status: 401 })
const cart = await ecommerce.cart.getCart(user.id)
```

The rest of the route stays the same. The order's `user` is taken from the cart, not from `orderData`. `owner` is not needed here, because `getCart(user.id)` only returns that user's cart. Pass `owner: { userId: user.id }` to `createOrderFromCart` when the cart id comes from the request.

## Connecting payments

The plugin stores `paymentStatus`, `paymentMethod` (free text) and `paymentId` (free text, for your payment provider's transaction id) on an order and never sets them itself. Update the order with the Local API. A typical flow:

1. **Checkout.** Call `createOrderFromCart`. The order's `status` and `paymentStatus` are both `pending`, and the order holds its stock and coupon use from this moment.
2. **Start the payment** for `order.total` with your payment provider. Take the amount from the order, not from the browser. Put the order's id in the payment's metadata and store the provider's id on the order as `paymentId`.
3. **Webhook.** In the route your payment provider calls, verify the provider's signature and read the order id from the metadata. Then update the order. This is also the place to send the confirmation email, or to queue a job that sends it.

   ```typescript
   // `orderId` and `paid` come from the webhook's verified payload.
   const order = await payload.findByID({ collection: 'orders', id: orderId, depth: 0 })

   if (!paid && order.paymentStatus === 'paid') {
     // A "failed" or "expired" event that arrives after the payment succeeded changes nothing.
   } else if (paid && order.status === 'cancelled') {
     // Paid after your job for abandoned orders (step 4) cancelled the order. Its stock is released, so record the payment and refund it.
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

**A payment for an order that is already cancelled.** The plugin does not stop you from setting a cancelled order back to `processing`, but it does not take the stock or count the coupon use again, so that order would hold nothing. That is why the webhook code in step 3 checks `status` first. Refund the payment, or create a new order for the same lines, which checks and takes the stock again and is rejected when the stock is gone:

```typescript
const old = await payload.findByID({ collection: 'orders', id: orderId, depth: 0 })
// A line is { product, variant?, quantity, price, total }, with `price` the unit price. Row ids that are
// copied along are replaced: the new order gets row ids of its own.
const items = old.items.map(({ product, variant, quantity, price, total }) => ({ product, variant, quantity, price, total }))
const { subtotal, shipping, tax, total, shippingAddress, customerEmail, user } = old
await payload.create({
  collection: 'orders',
  // Your generated types require `total` and `status` on a create. The plugin computes the
  // total again and replaces the one passed here.
  data: { items, subtotal, shipping, tax, total, shippingAddress, customerEmail, user, paymentStatus: 'paid', status: 'processing' },
})
```

A direct create trusts the caller with `items[].price`, `items[].total`, `subtotal`, `shipping`, a manual `discount` and, without the `calculateTax` option, `tax`. Each line needs `product`, `quantity`, `price` and `total`, and the order needs `subtotal`. The plugin checks the variant names, refuses a line without a variant for a product that has variants, checks the stock, applies a `coupon`, takes the stock, and sets `total`, `orderNumber` and `accessToken` itself.

The demo in this repository wires this up with [@xtr-dev/payload-billing](https://github.com/xtr-dev/payload-billing): a Payload collection hook on the payments collection in [`dev/payload.config.ts`](https://github.com/xtr-dev/payload-ecommerce/blob/main/dev/payload.config.ts) copies the payment status to the order.

## Guest checkout and order links

An order created from a guest cart has no `user`. `customerEmail` is optional, so pass it in `orderData` to be able to reach the customer. Guest carts and guest orders cannot be read through REST or GraphQL except by a shop admin, so a guest gets back to their order with its [access token](#concepts). Put the token in the link you give the customer, and look the order up with it:

```typescript
// In the browser, with the JSON that the checkout route answered:
window.location.assign(`/orders/${orderNumber}?token=${accessToken}`)

// In the server component of the order page, with both values straight from the URL:
const order = await getEcommerce(payload).orders.getOrderByToken({ orderNumber, token })
if (!order) notFound() // from 'next/navigation'
```

`order.items` holds the lines to show: each has `quantity`, `price`, `total`, `variant` and the `product` as `{ id, title, slug, sku, images }`.

`getOrderByToken` returns `null` for a wrong token and for an order that does not exist alike, so order numbers cannot be probed. Whoever has the link can see the order, and the plugin does not expire or rotate tokens. [Order access tokens](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#order-access-tokens) lists where the token can and cannot be read.

## Showing products

Everyone can read products with status `active` through Payload's REST and GraphQL API, for example `GET /api/products?where[slug][equals]=blue-shirt`. The response holds every field of the product, including `inventory`, each variant's `inventory`, `sku`, `barcode` and `compareAtPrice`, so keep nothing on a product that visitors may not see. Products with status `draft` or `archived` are returned to shop admins only.

In server code, `ecommerce.products.getProducts()` returns a page of `active` products, optionally filtered by `category` (a category's id), `search` (text in the title, the SKU or the description, ignoring case, and in the fields of the `productSearchFields` option), `minPrice` and `maxPrice`, and `ecommerce.products.getProduct(id)` returns one `active` product and throws Payload's `NotFound` for any other id. Both are safe to call with an id or filters from a URL. For drafts and archived products, in an admin screen of your own for example, pass `allowAnyStatus: true`: `getProducts({ status: 'draft', allowAnyStatus: true })` or `getProduct(id, { allowAnyStatus: true })`. Only the boolean `true` counts, which a query string cannot contain. Your own `payload.find({ collection: 'products' })` calls bypass access control like every Local API call, so add `where: { status: { equals: 'active' } }` or pass `overrideAccess: false`. Categories have a `name`, a `slug` and an optional `parent`, and serve to group products and to restrict coupons.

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
- Customers cannot list or read coupons. Check a code on the server with `validateCoupon`. A coupon's `usageCount` is counted by the plugin and cannot be set or changed through the admin panel, REST or GraphQL: a count sent with a create or an update is ignored. Server code sets it with the Local API.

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
| `allowFractionalQuantities` | `boolean` | `false` | With `true`, a cart or order line can have a quantity that is not a whole number, such as 0.25 or 1.5, for a shop that sells by weight or length. See [Quantities](#quantities) |
| `allowLinesWithoutVariant` | `boolean` | `false` | With `true`, a cart or order line for a product that has variants can name none. It is then the product itself: priced at the product's `price` and drawing from the product's stock. By default such a line is rejected with `variant_required`. See [Stock](#stock) |
| `maxQuantityCap` | `number \| false` | `10` | The highest `maxQuantity` a cart reports, so that a customer learns the stock of a product only when it is below this number. It limits what is reported, not what can be ordered. `false` leaves `maxQuantity` out. See [Stock](#stock) |
| `productSearchFields` | `string[]` | none | Text fields you added to products that `getProducts({ search })` also looks in, for example `['summary']`. Each has to be a top-level `text` or `textarea` field. A name the products collection has no such field for stops Payload at startup. See [Searching more product fields](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#searching-more-product-fields) |
| `hooks.calculateTax` | `(orderData) => number \| Promise<number>` | none | Returns the tax of an order. See [Prices, tax and totals](#prices-tax-and-totals) |
| `hooks.beforeCreateOrder` | `(order) => Promise<order>` | none | Receives the data of a new order, with the fields of the orders collection, before its total is computed. Returns the data to save, for example with a handling fee added to `shipping`. A throw fails the create before anything is written |
| `hooks.afterCreateOrder` | `(order) => Promise<void>` | none | Runs after the order's stock was taken and its coupon use counted. A throw undoes the create: no order is stored, and the stock and the coupon use are released. Do not send emails here: a mailer that throws cancels the order, and on a database with transactions the email can go out for an order that is rolled back afterwards |
| `cartCleanupTask` | `boolean \| { schedule?: { cron: string; queue: string }[] }` | `false` | A cart expires 30 days after its last change and is then ignored by the helpers, but stays in the database. This option registers a Payload jobs task that deletes expired carts. See [Cart expiry and cleanup](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#cart-expiry-and-cleanup) |
| `disabled` | `boolean` | `false` | Keeps the collections and their access rules and removes the plugin's collection hooks and the cart cleanup task, to switch the shop off without a schema change: no totals, tax, coupon checks, stock changes, slugs or cart subtotals. See [the `disabled` option](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md#the-disabled-option) |

The three `hooks` options are functions of this plugin, not Payload hooks. `beforeCreateOrder` and `afterCreateOrder` run for every order that is created, also through the admin panel, and receive no `req`: get the Payload instance with `getPayload({ config })`. See [Order hooks](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#order-hooks).

## Prices, tax and totals

- **Unit price.** The exported `resolveUnitPrice(product, variant?)` returns what one unit costs: the variant's own price when it has one, else `product.price`. A variant price of `0` is a real price. The cart subtotal and `createOrderFromCart` use this function, and it has no server-only imports, so use it wherever your storefront shows a line price.
- **Rounding.** The plugin rounds what it calculates with the `roundMoney` option: cart subtotals, line totals, coupon discounts, the result of `calculateTax` and order totals. The default rounds to two decimals, which suits major units. For integer cents pass `roundMoney: Math.round`, so that 10% of 1995 is 200 and not 199.5. Amounts you pass in (prices, `shipping`, a manual `discount`) are stored as given.
- **Total.** `total = subtotal − discount + tax + shipping`, computed when an order is saved. A `total` passed by the caller is ignored. A `discount` larger than the subtotal is lowered to the subtotal, so tax and shipping are still charged on a fully discounted order.
- **Tax.** Tax is an amount added on top of the subtotal. Without the `hooks.calculateTax` option it is the `tax` your server code passes in `orderData`, or 0. With the option, the plugin calls your function for every new order, and for an update that changes the order's lines, amounts or addresses, and stores the amount it returns. The function receives `{ items, subtotal, discount, shipping, shippingAddress, billingAddress }`, and when it throws, the create or update fails and nothing is saved. [Tax calculation](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#tax-calculation) has an example. For prices that already include VAT, leave the option out and work out the VAT portion for display yourself.

## Coupons

A coupon has a `code`, a `type` (`percentage`, `fixed` or `freeShipping`) and a `value`: the percentage, or the fixed amount. Create one in the admin panel or in server code:

```typescript
await payload.create({
  collection: 'coupons',
  data: { code: 'WELCOME10', type: 'percentage', value: 10, maxDiscount: 20, minPurchase: 50, status: 'active' },
})
// 10% off orders of 50 or more, at most 20 off. `{ type: 'fixed', value: 5 }` takes 5 off.
// A coupon's status is 'active' by default. It is passed here because your generated types require it.
```

A coupon is applied when an order is created with it: pass the code the customer typed as `orderData.couponCode`. The plugin checks the coupon's status and dates, its usage limits, the minimum purchase and its product and category restrictions, and rejects the order when one fails. Otherwise it sets the order's `discount`, never to more than the subtotal, or sets `shipping` to 0 for a `freeShipping` coupon. A `discount` passed together with a coupon is ignored. The coupon's `usageCount` goes up by one, and down again when the order is cancelled or refunded. The other fields and the checks in order are under [Coupon fields](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md#coupon-fields).

To show the discount before the order exists, run the same checks with `ecommerce.coupons.validateCoupon({ code, cartTotal, userId, productIds, categoryIds })`. From a cart that `getCart` returned, pass:

- `cartTotal`: the cart's `subtotal`.
- `userId`: the id of the signed-in customer. Leave it out for a guest.
- `productIds`: the `product.id` of each line.
- `categoryIds`: the ids in `product.categories` of each line.

It returns `{ valid: true, code, type, value, discount, freeShipping }` for a coupon that can be used (a `freeShipping` coupon has no `value`), and `{ valid: false, code, reason, error, discount: 0, freeShipping: false }` for one that cannot. `discount` is the amount the coupon takes off this cart. `reason` says why a coupon is not valid, and is one of the `coupon` reasons under [When an order is rejected](#when-an-order-is-rejected). With the reason `min_purchase` the result also has `minPurchase`. The result holds nothing else about the coupon, so a route can answer the browser with it. Server code that needs the coupon document passes `{ fullDocument: true }` as the second argument and gets it as `coupon`.

## Quantities

The quantity of a cart or order line is a whole number of at least 1. Anything else is rejected with `{ type: 'line', reason: 'invalid_quantity' }`: a fraction, `NaN`, `Infinity`, and text that is not a whole number. This holds for `addToCart` and `updateCartItem`, for a cart or an order saved through the Local API, REST, GraphQL or the admin panel, and for `createOrderFromCart`. `updateCartItem` still removes the line for a quantity of 0 or less.

A shop that sells by weight or length turns fractions on for all of its products:

```typescript
payloadEcommerce({ allowFractionalQuantities: true })
```

- A quantity is then a number above 0 with at most six decimals, so `0.25` and `1.005` are accepted and `0` and `1/3` are not. Round a computed quantity before you pass it.
- A line's total is the unit price times the quantity, rounded with `roundMoney`. Half of the smallest unit rounds up: 0.5 at 19.99 is 10.00. The exported `calculateLineTotal(price, quantity, roundMoney)` is the function the plugin uses.
- Stock numbers can be fractions too. The plugin rounds a stock number to six decimals whenever an order changes it, so three orders of 0.1 take a stock of 0.3 to exactly 0.
- A line's `maxQuantity` and the `maxQuantityCap` option can be fractions as well, with at most six decimals: a stock of 0.3 with 0.1 in another line of the cart reports 0.2.
- The option is for the whole shop. To sell some products per piece, check their quantities in your own route or in a hook on the carts collection.

A cart that already holds a quantity the shop no longer accepts, for example 1.5 from before the option was turned off, keeps working: other lines can be added and removed. `createOrderFromCart` rejects the order with `invalid_quantity` and the product of that line until the customer sets the line to a valid quantity with `updateCartItem` or removes it. An order that was stored with such a quantity can still be updated, cancelled and refunded, and gives back the units it took.

## Stock

A line draws from one stock number, or from none:

| The line | `inventory.trackQuantity` on | `inventory.trackQuantity` off |
| --- | --- | --- |
| Names a variant that has an `inventory` number | The variant's number | The variant's number |
| Names a variant whose `inventory` is empty | The product's `inventory.quantity` | No stock: any quantity can be ordered |
| Names no variant | The product's `inventory.quantity` | No stock: any quantity can be ordered |

The last row is a product without variants. For a product that has variants it only exists with the option `allowLinesWithoutVariant: true`; without it the line is rejected before any stock is looked at.

<p align="center"><img src="https://raw.githubusercontent.com/xtr-dev/payload-ecommerce/main/.github/assets/screenshots/admin-product-variants-stock.png" width="820" alt="The Variants field of a product in the Payload admin panel: two variants, each with a name, SKU, optional price override and its own Inventory number."></p>

A variant's own number always counts. `trackQuantity` only decides whether the product's `inventory.quantity` is used, and a variant number of `0` means that variant is sold out. To sell a variant without a limit, leave its `inventory` empty on a product with `trackQuantity` off. `inventory.lowStockThreshold` is a field for your own use and changes nothing here. There are no backorders: a line cannot be ordered beyond its stock number.

The cart helpers tell the customer how much can be ordered without telling the stock. Every line of the cart they return has a `maxQuantity`: the highest quantity the line can be set to and still be ordered now. Use it as the upper limit of a quantity selector, and to say "Only 3 left".

```typescript
payloadEcommerce({ maxQuantityCap: 10 }) // the default
```

- For a line that draws from a stock number, `maxQuantity` is that stock, less what the other lines of the same cart take from the same number. The line's own quantity is not subtracted.
- It is never more than `maxQuantityCap`. A product with 4,000 in stock and a product whose stock is not tracked both report 10. A `maxQuantity` below the cap is the stock that is left for the line.
- It is 0 for a line that cannot be ordered: sold out, no longer for sale, a variant the product no longer has, or no variant where the product has some.
- The cap is not a purchase limit. A line for 25 units is accepted when there are 25 in stock.
- `maxQuantityCap: false` leaves `maxQuantity` out of every cart. A cap of `0`, a negative number, `Infinity` or a fraction (without `allowFractionalQuantities`) throws when the config is built.

The line's `product` and `variant` carry a `maxQuantity` too, which does not count what is in the cart. The exact rules are in the [helpers reference](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#how-many-can-be-ordered). `getProducts` and `getProduct` return product documents, which hold the stock numbers themselves, so they have no `maxQuantity`.

When an order is created with any status except `cancelled` or `refunded`, the plugin checks the stock of every line, rejects an order that asks for more than is available, and takes the stock. When the order's `status` changes to `cancelled` or `refunded`, its stock and coupon use are released, once, also when it is cancelled twice by a double submit. The read-only order fields `inventoryReduced` and `couponUsageCounted` record what an order still holds.

## When an order is rejected

A rejected order fails with an `OrderRejectedError`, whether it was created with `createOrderFromCart`, the Local API, REST, GraphQL or the admin panel. It is a Payload `ValidationError` (HTTP status 400) whose `message` is the reason in English. `getOrderRejection(error)` returns the reason as data, or `undefined` for any other error, such as a missing address field or a database error:

| `type` | `reason` | Also on the object |
| --- | --- | --- |
| `stock` | `out_of_stock` | `product`, `variant?`, `requested`, `available?` |
| `line` | `unknown_variant`, `variant_required` (the product has variants and the line names none), `product_unavailable` (the product is not `active` or does not exist), `invalid_quantity` (see [Quantities](#quantities)) | `product`, `variant?`, `quantity?`, `variantChoices?` |
| `coupon` | `not_found`, `inactive`, `not_yet_valid`, `expired`, `usage_limit`, `customer_required`, `customer_limit`, `min_purchase`, `not_applicable` | `minPurchase?` |
| `amount` | `subtotal_mismatch`: your server code passed an `orderData.subtotal` that differs from the cart's lines. Leave `subtotal` out | `expected`, `received` |
| `cart` | `checkout_in_progress` (another `createOrderFromCart` call holds the cart), `already_ordered` (an order was made from the cart and it has not changed since) | |

A cart rejects a new line with the same error when the product does not have the variant named, has variants while the line names none, does not exist or is not `active`, and a new or changed line whose quantity is not valid. It also rejects a change to its lines while it is being checked out. `getOrderRejection` therefore reads the reason from a failed `addToCart` too. A line that is already in a cart is not checked again until `createOrderFromCart`, which then rejects the order until the line is removed. A cart read shows such a line with the `availability` `unavailable` or `variant_required`. Every field is described in [Order rejections](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/order-rejections.md).

## Database support

Taking stock, releasing it and counting a coupon use are each one conditional database statement, so two orders placed at the same moment for the last unit cannot both succeed. The plugin's tests assert this on the adapters below, on Payload 3.37 and 3.94.

| Adapter | Atomic stock and coupon statements | Transactions | When creating or cancelling an order fails partway |
| --- | --- | --- | --- |
| `@payloadcms/db-postgres` | Yes | Yes | Everything is rolled back |
| `@payloadcms/db-mongodb`, replica set named in the connection URL | Yes | Yes | Everything is rolled back |
| `@payloadcms/db-mongodb` without a replica set | Yes | No | The plugin undoes a failed create itself. A failed cancellation can leave part of the stock unreleased |
| `@payloadcms/db-sqlite` | Yes | No, unless the adapter is given `transactionOptions` | The same as MongoDB without a replica set |
| Other adapters, such as Vercel Postgres and D1 | Not tested | Not tested | |

On an adapter that is not in the table, or when the stock or usage field has a custom `dbName`, the plugin can fall back to reading a number and writing it back, which can oversell under simultaneous orders. It then logs a warning that starts with `[payload-ecommerce] No atomic`. On a database without transactions the plugin logs one warning at startup. Setting the environment variable `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING` to `true` silences it. The variable is read by `@xtr-dev/payload-tx`, not by this plugin. [Database details](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md) covers the fallback and the startup warning, MongoDB's write conflicts under simultaneous orders, and how to repair a cancellation that failed partway.

## Compared with `@payloadcms/plugin-ecommerce`

Payload's own plugin differs in three ways, according to its documentation and its package at version 3.96.0:

- It includes payment adapters (Stripe), a React provider with hooks, and multiple currencies. This plugin has none of those and no React dependency.
- It creates the order and reduces stock when a payment is confirmed, and its documentation mentions no coupons and says it does not handle taxes. This plugin creates the order before the payment, takes stock at that moment, and has coupons and a `calculateTax` option.
- It requires the exact Payload version it is released with (`"payload": "3.96.0"`). This plugin accepts Payload `^3.37.0`.

## Limits and what is not included

Behaviour to plan for:

- **A second checkout of the same cart is rejected**, with `checkout_in_progress` or `already_ordered`. A checkout that stopped halfway, for example because the process died, holds its cart for 15 minutes.
- **Unpaid orders keep their stock** until you cancel them. See [Connecting payments](#connecting-payments).
- **Carts and orders cannot have drafts.** The plugin claims a cart for checkout, and an order for the release of its stock, with a statement that Payload's drafts would undo. A config that turns `versions.drafts` on for the carts or the orders collection throws at startup with an error that names the collection. Versions without drafts work, and so do drafts on products, categories and coupons.
- **`addToCart` does not check stock.** A cart can hold more units than are in stock, and the order is then rejected. Each line of the returned cart says so in its `availability`, and its `maxQuantity` is the most that can be ordered.
- **Cart prices are not frozen.** The order is priced from the products at the moment it is created, which can differ from the subtotal the customer last saw.
- **Changing the lines or the coupon of an existing order does not adjust stock, coupon use or discount.** The admin panel allows it. Cancel the order and [create a new one](#connecting-payments) instead.
- **`getUserOrders` returns the 10 newest orders** and has no paging arguments. The [helpers reference](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#order-helpers) shows the `payload.find` call for the next page.
- **Order numbers are not sequential.** A number is `ORD-`, the time in milliseconds and six random digits, and the field is unique. The plugin never gives a number that a stored order has, and `createOrderFromCart` writes its order again with a new number when another server took the same one at the same moment. A direct `payload.create` in that last case, which takes two servers drawing the same six digits in one millisecond, fails with a Payload `ValidationError` on `orderNumber` (on MongoDB with a replica set, with the transient write conflict), as does an `orderNumber` of your own that is in use. See [Order numbers](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md#order-numbers).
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

The [`dev` directory](https://github.com/xtr-dev/payload-ecommerce/tree/main/dev) holds a Next.js storefront built on the plugin, with payments through @xtr-dev/payload-billing's test provider. Clone the repository and run `pnpm install` and `pnpm dev` to try it. Its cart and checkout routes follow the [Security](#security) rules, but it has no sign-in and its pages are not kept as carefully as the routes under [Checkout](#checkout), so start from those.

<p align="center"><img src="https://raw.githubusercontent.com/xtr-dev/payload-ecommerce/main/.github/assets/screenshots/storefront-product-variants.png" width="820" alt="A product page of the demo storefront: a hooded sweatshirt at $59.00 marked in stock, with five size and colour variants to choose from, a quantity selector and an Add to Cart button."></p>

Development setup and tests are in [CONTRIBUTING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/CONTRIBUTING.md), upgrade notes in [UPGRADING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/UPGRADING.md), and issues go to [GitHub](https://github.com/xtr-dev/payload-ecommerce/issues).

MIT © [xtr.dev](https://github.com/xtr-dev)
