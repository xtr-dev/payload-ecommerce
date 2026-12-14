# Getting started

A first shop with `@xtr-dev/payload-ecommerce`: install it, say who the shop admin is, update the schema, and place an order from a script. The terms are explained in [Concepts](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/concepts.md).

## 1. Install

```bash
pnpm add @xtr-dev/payload-ecommerce
```

## 2. Add the plugin and say who the shop admin is

A shop admin is a user who may manage products, coupons and every order and cart. The plugin's collections are [closed to everyone else](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/access-control.md) apart from what a customer needs, so you have to say who the shop admins are. This config keeps customers and shop admins in one `users` collection and tells them apart with a `role` field:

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

## 3. Update the database schema and the types

- **Postgres and SQLite**: the plugin adds tables. In development Payload pushes the schema on start. For a database you manage with migrations, run `payload migrate:create` and `payload migrate`. Do the same after upgrading the plugin, because a release can add fields.
- **MongoDB**: nothing to do.
- Run `payload generate:types` so that the helpers return your generated `Product`, `Cart`, `Order` and `Coupon` types.

On SQLite, and on MongoDB without a replica set, the plugin logs one warning at startup that writes spanning several documents are not atomic. Orders work, but a cancellation that fails partway can leave part of the order's stock unreleased. See [Database support](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md).

## 4. Create a shop admin and a product, and order the product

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

The order was priced from the product on the server. A cart stores no prices: its `subtotal` is recomputed from the products on every save. The Large variant's `inventory` went from 3 to 1 when the order was created, before any payment.

The product's `inventory.quantity` is still 10, because Large has a stock number of its own. The cart still exists and is empty. Sign in to the admin panel as `admin@example.com` to see the order under Orders, and change the password there.

When the order cannot be created (not enough stock, an invalid coupon, a product that is no longer `active`), `createOrderFromCart` throws and the cart keeps its contents. See [When an order is rejected](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/order-rejections.md). [Checkout](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/checkout.md) shows the same calls behind routes that a browser can use, and [Connecting payments](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/payments.md) how to mark the order paid.

## The demo storefront

The [`dev` directory](https://github.com/xtr-dev/payload-ecommerce/tree/main/dev) holds a Next.js storefront built on the plugin, with payments through @xtr-dev/payload-billing's test provider. Clone the repository and run `pnpm install` and `pnpm dev` to try it. Its cart and checkout routes follow the [Security](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/security.md) rules, but it has no sign-in and its pages are not kept as carefully as the routes under [Checkout](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/checkout.md), so start from those.

<p align="center"><img src="https://raw.githubusercontent.com/xtr-dev/payload-ecommerce/main/.github/assets/screenshots/storefront-product-variants.png" width="820" alt="A product page of the demo storefront: a hooded sweatshirt at $59.00 marked in stock, with five size and colour variants to choose from, a quantity selector and an Add to Cart button."></p>
