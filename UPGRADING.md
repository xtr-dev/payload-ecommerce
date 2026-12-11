# Upgrading

Notes for upgrading `@xtr-dev/payload-ecommerce`, newest first. They cover what you have to change or check. The full list of changes per version is in [CHANGELOG.md](CHANGELOG.md).

After every upgrade on Postgres or SQLite, create and run a migration (`payload migrate:create`, `payload migrate`) if you manage the schema with migrations, and run `payload generate:types`.

## After 0.3.2

- The plugin depends on [`@xtr-dev/payload-tx`](https://github.com/xtr-dev/payload-tx), which your package manager installs with it.
- When Payload starts on a database without transactions (SQLite by default, MongoDB without a replica set in the connection URL), the plugin logs one warning. Set `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true` if you run that way on purpose. See [Database support](README.md#database-support).

## 0.3.0

- **`createOrderFromCart` reads the order's fields from `orderData` only.** 0.2.0 and earlier also read `shippingAddress`, `billingAddress`, `paymentMethod` and `notes` next to `cartId`. Move them into `orderData`. A call without `orderData.shippingAddress` throws `Shipping address is required: pass it as orderData.shippingAddress`.
- **A coupon with status `expired` is refused with `Coupon has expired`.** 0.2.0 said `Coupon is not active`. Match on `reason` (`expired`) instead of the text.
- **Orders have an `accessToken` field**, which is a new column on Postgres and SQLite. Orders created before the upgrade have no token and are never returned by `getOrderByToken`. An update through the Local API cannot set the field, so to give old orders a token, write it through the database adapter, which runs no hooks:

  ```typescript
  import { randomBytes } from 'crypto'

  const { docs } = await payload.find({ collection: 'orders', depth: 0, pagination: false })

  for (const order of docs) {
    if (!order.accessToken) {
      await payload.db.updateOne({
        collection: 'orders',
        data: { accessToken: randomBytes(32).toString('base64url') },
        where: { id: { equals: order.id } },
      })
    }
  }
  ```

- An order that is refused for stock or coupon carries its cause as data. See [When an order is rejected](README.md#when-an-order-is-rejected).

## 0.2.0

- **`useEcommerce` is renamed to `getEcommerce`.** The old name still works and is deprecated. It is not a React hook, and the `use` prefix makes the `react-hooks/rules-of-hooks` lint rule reject calls from server actions and route handlers.
- **The helpers return your generated document types** instead of untyped documents. Code that cast the results may no longer need to, and code that relied on `any` may show type errors. See [Typed results](README.md#typed-results).
- **A coupon refusal has a `reason`**, and a coupon with a `customerLimit` is refused for an order without a user (`customer_required`).

## 0.1.0

0.1.0 changed access rules, totals, stock handling, coupons and cart expiry. See the [0.1.0 section of the changelog](CHANGELOG.md).
