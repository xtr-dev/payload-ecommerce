# Payments and refunds with payload-billing

The `@xtr-dev/payload-ecommerce/billing` entry connects the shop to [@xtr-dev/payload-billing](https://plugins.xtr.dev/billing/). Add it when you take the payments for your orders with that plugin. Without it, the shop stays payment-agnostic and you wire payments yourself as in [Connecting payments](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/payments.md).

The entry adds:

- an `order` relationship on billing's payments collection;
- a hook that copies a payment's status to its order;
- an automatic refund of a payment that arrives for an order that was cancelled first;
- `POST /api/orders/:id/refund`, which refunds an order in full;
- a **Refund order** button in the sidebar of an order in the admin panel.

## Requirements

- `@xtr-dev/payload-billing` 0.16 or 0.17. It is an optional peer dependency: install it yourself.
- `payloadEcommerce()` and `billingPlugin()` in the same Payload config.
- On Postgres, Payload 3.47 or later for refunds. With an older Payload, billing 0.16's `refundPayment` fails with `null value in column "provider" of relation "payments"`. The endpoint then answers `400`, and the refund of a late payment is logged as an error. Payments and the order sync work on every Payload version the shop supports.

## Set it up

1. Install billing next to the shop:

   ```bash
   pnpm add @xtr-dev/payload-billing
   ```

2. In your Payload config, add `ecommerceBilling()` to `plugins` after both other plugins. It reads the collections they created, so it throws at startup when it comes first.

   ```typescript
   import { payloadEcommerce } from '@xtr-dev/payload-ecommerce'
   import { ecommerceBilling } from '@xtr-dev/payload-ecommerce/billing'
   import { billingPlugin, testProvider } from '@xtr-dev/payload-billing'

   export default buildConfig({
     // ...your collections, db, editor and secret
     plugins: [
       payloadEcommerce({ isAdmin: ({ req }) => req.user?.role === 'admin' }),
       billingPlugin({ providers: [testProvider({ enabled: true })] }),
       ecommerceBilling(),
     ],
   })
   ```

3. Run `payload generate:importmap`. The admin panel finds the refund button through the import map, at `@xtr-dev/payload-ecommerce/billing/client#RefundOrderButton`.

4. On Postgres and SQLite, create and run a migration (`payload migrate:create`, `payload migrate`). The payments table gets an `order_id` column.

5. Run `payload generate:types`. Your `Payment` type then has `order`.

## Pay for an order

Create the payment with the order in its `order` field and the order's total as the amount. Take the amount from the order, never from the browser.

```typescript
const order = await ecommerce.orders.createOrderFromCart({ cartId, orderData })

const payment = await payload.create({
  collection: 'payments',
  data: {
    amount: Math.round(order.total * 100), // billing counts in cents; skip the * 100 if your prices are cents
    currency: 'EUR',
    order: order.id,
    provider: 'mollie',
    status: 'pending',
  },
})
// Send the customer to payment.checkoutUrl.
```

From here on, the provider's webhook changes the payment, and the entry changes the order.

## What a payment does to its order

The entry acts when a payment's `status` changes. It updates the order in the same request, and so in the same transaction.

| The payment becomes | The order is | The order becomes |
| --- | --- | --- |
| `succeeded` | `pending` | `status: processing`, `paymentStatus: paid`. `paymentMethod` is the provider, `paymentId` the provider's payment id |
| `failed` or `canceled` | `pending` | `status: cancelled`, `paymentStatus: failed` |
| `refunded` | paid (`paymentStatus: paid`) | `status: refunded`, `paymentStatus: refunded` |
| `refunded` | `cancelled` | `paymentStatus: refunded`; `status` stays `cancelled` |
| `succeeded` | `cancelled` | unchanged, and the payment is refunded. See the next section |

Any other change leaves the order alone. A partial refund (`partially_refunded`) does not change the order, because the plugin releases stock for whole orders only.

Stock and coupon use follow the order's `status`, as they always do. A `cancelled` or `refunded` order gives them back once, however many payment updates arrive. See [Stock](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/stock.md).

To change a payment without touching its order, set the context key `SKIP_ORDER_SYNC` on the write:

```typescript
import { SKIP_ORDER_SYNC } from '@xtr-dev/payload-ecommerce/billing'

await payload.update({ collection: 'payments', id, data: { status: 'failed' }, context: { [SKIP_ORDER_SYNC]: true } })
```

## A payment for a cancelled order

An order can be cancelled while its customer is still paying. For example, a job of yours cancels orders that stayed unpaid for an hour. The order's stock is then for sale again, so the order cannot be delivered. When its payment succeeds after that, the entry refunds the payment in full.

The refund starts after the payment's new status is committed, never inside the request's transaction. `refundPayment` of billing needs this: it stores its refund before it asks the provider for the money. On a database without transactions the status is stored already, and the refund starts at once.

The refund uses the idempotency key `late-payment-<payment id>`, so a webhook that arrives twice refunds once. A refund that fails is logged as an error. Retry it from the payment in the admin panel.

## Refund an order

`POST /api/orders/:id/refund` refunds the newest paid payment of the order, in full, through billing's `refundPayment`. When the refund succeeds the payment becomes `refunded`, and the order becomes `refunded` and gives back its stock and coupon use.

A successful call answers `200`:

```json
{
  "refund": { "id": 12, "amount": 3500, "status": "succeeded", "failureReason": null },
  "order": { "status": "refunded", "paymentStatus": "refunded" }
}
```

The refund's `status` can also be `processing` or `pending`, when the provider has not finished. The order changes when the provider reports the refund as done.

| Status | When |
| --- | --- |
| `403` | Nobody is signed in, or the `access` option refuses the user |
| `404` | There is no order with this id |
| `409` | The order has no paid payment, its payment was refunded in full some other way, or another refund of the payment is in progress. Try again in a moment for the last case |
| `400` | Billing refused the refund. The `error` field has its message |

The idempotency key is `order-<order id>-payment-<payment id>`. A second call for the same order, also a double click, returns the first refund and refunds nothing more. A payment that was partly refunded before is refunded for what is left.

### The Refund order button

On a paid order that is not cancelled or refunded, the sidebar shows **Refund order**. It asks for confirmation, calls the endpoint and reloads the page. Users who cannot save the order do not see it.

### Who may refund

By default, a user may refund an order when the orders collection's own `update` access allows that user to update that order. With the plugin's default access that means the shop admins of the `isAdmin` option. Customers cannot refund their own orders.

To decide differently, pass `access`. It receives the request and the order, read without access control:

```typescript
ecommerceBilling({
  access: ({ req }) => req.user?.role === 'admin' || req.user?.role === 'support',
})
```

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `access` | the orders collection's `update` access | `({ req, order }) => boolean`. Who may call the refund endpoint |
| `paymentsCollection` | `'payments'` | The slug of billing's payments collection. Set it when you gave billing another one through `collections.payments` |
| `disabled` | `false` | Keeps the `order` field and the button's place, so the schema does not change, but adds no hook and no endpoint |

The slug of the orders collection is read from `payloadEcommerce()`, also when you renamed it.

## Limits

- The entry does not check that a payment's amount matches the order's total. Your checkout code sets the amount.
- A payment that fails for an order that is already `processing` changes nothing. That happens when an order has a second payment.
- Refunds are for the whole order. To refund part of an order, call billing's `refundPayment` with an `amount`. The order stays paid.
- The entry does not change invoices. Void an invoice of a failed payment yourself if you use them.
