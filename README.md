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

## Quick start

Install the package as shown in [Install and requirements](#install-and-requirements). Add the plugin to your Payload config and tell it who the shop admins are. Everyone else gets only what a customer needs:

```typescript
// payload.config.ts
import { payloadEcommerce } from '@xtr-dev/payload-ecommerce'
import { buildConfig } from 'payload'

export default buildConfig({
  collections: [Users, Media], // Users has a `role` field that only admins may set, Media is an upload collection
  plugins: [payloadEcommerce({ isAdmin: ({ req }) => req.user?.role === 'admin' })],
  // ...your db, editor and secret
})
```

On Postgres and SQLite, run `payload migrate:create` and `payload migrate` (or let Payload push the schema in development). Run `payload generate:types` so the helpers return your generated types.

The admin panel then has Products, Categories, Carts, Orders and Coupons. In server code, the helpers put a product in a cart and turn the cart into an order:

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
    shipping: 500, // the amount you calculated, in cents like every amount
  },
})
// order.total is computed by the plugin. The stock of the product, or of the variant
// when it has a stock number of its own, is reduced by 2.
```

[Getting started](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/getting-started.md) has the full config, with the access rules your `users` and `media` collections need, and a script that creates a shop admin, a product and an order.

## Install and requirements

```bash
pnpm add @xtr-dev/payload-ecommerce
```

| Requirement | Details |
| --- | --- |
| Payload | `^3.37.0` (the only required peer dependency). Developed on 3.94. CI runs the tests on 3.37.0 and 3.94.2. One optional feature, a `schedule` for the [`cartCleanupTask` option](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/options.md), needs 3.49.0 or later |
| Node.js | `^22.23.5`, `^24.22.3` or `>=26.13.1`. The package is ESM only |
| Database | `@payloadcms/db-postgres`, `@payloadcms/db-mongodb` or `@payloadcms/db-sqlite`. They differ in what happens when creating or cancelling an order fails partway. See [Database support](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md) |
| Your Payload config | An auth collection for the customers who sign in (`users` by default), an upload collection for product images (`media` by default) and an `editor`, because the product description is a rich text field. Without the upload collection or the editor the config fails to build (`InvalidFieldRelationship`, `MissingEditorProp`) |

The main entry has no React code and no admin components, so it needs no particular Next.js or React version and no `generate:importmap` run. Only the optional [billing entry](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/billing.md) adds an admin component.

The plugin reads no environment variables. Its dependency `@xtr-dev/payload-tx` reads one, `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING`, which silences a startup warning (see [Database support](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md)).

## Live demo

[Kiln](https://kiln.xtr.dev/) is a demo site for a made-up ceramics studio, built on Payload with this plugin and five other xtr-dev plugins. Its shop on [/shop](https://kiln.xtr.dev/shop) uses this plugin for products, categories, search, the cart, discount codes, stock and orders, with payment through [@xtr-dev/payload-billing](https://github.com/xtr-dev/payload-billing).

Guests can order without an account. The codes `WELCOME10`, `FREESHIP` and `STUDIO5` work at checkout. [/showcase#ecommerce](https://kiln.xtr.dev/showcase#ecommerce) shows how it is wired, and the plugin is configured in [`src/plugins/ecommerce.ts`](https://github.com/xtr-dev/payload-showcase/blob/main/src/plugins/ecommerce.ts).

## Documentation

The full manual is at **[plugins.xtr.dev/ecommerce](https://plugins.xtr.dev/ecommerce/)**. The same pages are in [`docs/`](https://github.com/xtr-dev/payload-ecommerce/tree/main/docs):

- [Getting started](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/getting-started.md): install, the shop admin, the schema, a first order, and the demo storefront
- [Concepts](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/concepts.md): customers and guests, lines, variants, money, order and payment status, access tokens
- [Security](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/security.md): read this before you connect the helpers to a browser
- [Checkout](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/checkout.md): cart and checkout routes for Next.js, and order links for guests
- [Connecting payments](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/payments.md): marking orders paid from a webhook, and cancelling abandoned orders
- [Payments and refunds with payload-billing](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/billing.md): the optional `@xtr-dev/payload-ecommerce/billing` entry, which links payments to orders, records what each order was paid and refunded, accepts an order paid in several payments, keeps the order status in step and refunds orders in full or in part
- [Showing products](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/products.md) and [Coupons](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/coupons.md)
- [Stock](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/stock.md), [Quantities](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/quantities.md) and [Prices, tax and totals](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/prices-and-tax.md)
- [Access control](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/access-control.md) and [Options](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/options.md)
- [Order rejections](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/order-rejections.md): why an order or a cart line is refused, as data
- Reference: [helpers, hooks and exports](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md), [collections and fields](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md), [database details](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md)
- [Limits and what is not included](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/limits.md), with a comparison with `@payloadcms/plugin-ecommerce`

## Limits

The plugin does not take payments, send emails or calculate shipping rates. It ships no custom cart or checkout endpoints and no React hooks or components: the collections keep Payload's standard REST and GraphQL API, and you write the routes that call the helpers. There is one currency and no tax-inclusive price mode. Payload's own `@payloadcms/plugin-ecommerce` does include payment adapters and React hooks. See [the comparison](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/limits.md#compared-with-payloadcmsplugin-ecommerce).

The full list is in [Limits and what is not included](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/limits.md).

## Works with

- [`@xtr-dev/payload-billing`](https://plugins.xtr.dev/billing/) takes the payments for orders. The optional entry `@xtr-dev/payload-ecommerce/billing` links its payments to orders, records what each order was paid and refunded, and refunds orders from the admin panel. See [Payments and refunds with payload-billing](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/billing.md).
- [`@xtr-dev/payload-tx`](https://plugins.xtr.dev/tx/) is installed with this plugin and handles its database transactions.

All xtr-dev plugins are listed on [plugins.xtr.dev](https://plugins.xtr.dev/).

## Upgrading

**v0.x**: minor versions may contain breaking changes until 1.0. See [UPGRADING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/UPGRADING.md) and the [changelog](https://github.com/xtr-dev/payload-ecommerce/blob/main/CHANGELOG.md).

## Demo, contributing and license

The [`dev` directory](https://github.com/xtr-dev/payload-ecommerce/tree/main/dev) holds a Next.js storefront built on the plugin; see [the demo storefront](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/getting-started.md#the-demo-storefront). Development setup and tests are in [CONTRIBUTING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/CONTRIBUTING.md), and issues go to [GitHub](https://github.com/xtr-dev/payload-ecommerce/issues).

MIT © [xtr.dev](https://github.com/xtr-dev)
