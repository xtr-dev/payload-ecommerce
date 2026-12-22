# Payments and refunds with payload-billing

The `@xtr-dev/payload-ecommerce/billing` entry connects the shop to [@xtr-dev/payload-billing](https://plugins.xtr.dev/billing/). Add it when you take the payments for your orders with that plugin. Without it, the shop stays payment-agnostic and you wire payments yourself as in [Connecting payments](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/payments.md).

The entry adds:

- an `order` relationship on billing's payments collection;
- a check that a payment for an order is for at most what the order has left to pay, so an order can be paid in several payments;
- hooks that keep the order's `amountPaid`, `amountRefunded` and `amountDue` from its payments and refunds, and set its status from them;
- an automatic refund of a payment that arrives for an order that was cancelled first;
- `POST /api/orders/:id/refund` and the `refundOrder` function, which refund everything an order paid or a part of it;
- a **Refund order** button in the sidebar of an order in the admin panel.

## Requirements

- `@xtr-dev/payload-billing` 0.16, 0.17, 0.18, 0.19 or 0.20. It is an optional peer dependency: install it yourself.
- `payloadEcommerce()` and `billingPlugin()` in the same Payload config.
- For the automatic refund of a late payment and for the refund endpoint and button, a provider that billing's `refundPayment` can refund through: Mollie, the test provider, or a custom provider that implements refunds. See the table below.
- On Postgres, Payload 3.47 or later for refunds. With an older Payload, billing 0.16's `refundPayment` fails with `null value in column "provider" of relation "payments"`. The endpoint then answers `400`, and the refund of a late payment is logged as an error. Payments and the order sync work on every Payload version the shop supports.

What the entry does with each of billing's providers:

| | Test provider | Mollie | Stripe |
| --- | --- | --- | --- |
| Keeps the order's ledger and status | Yes | Yes | Yes. A partial refund made in Stripe's dashboard is not counted, see [Refund a Stripe order](#refund-a-stripe-order) |
| Refunds a payment that arrives for a cancelled order | Yes, simulated | Yes | No. The refund fails and is logged as an error. Refund in Stripe's dashboard |
| Refund endpoint, `refundOrder` and **Refund order** button | Yes, simulated | Yes | No. The refund stops at the first Stripe payment and answers `400`. Refund in Stripe's dashboard |

Billing cannot issue Stripe refunds. Its `refundPayment` throws for a Stripe payment, and no retry changes that. See [Refund a Stripe order](#refund-a-stripe-order).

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

4. On Postgres and SQLite, create and run a migration (`payload migrate:create`, `payload migrate`). The payments table gets an `order_id` column. On a site with orders from a version before 0.15.0, run `backfillOrderLedger` once, as [UPGRADING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/UPGRADING.md) describes. With billing 0.18 and later the same migration also creates billing's `billing_upgrade_steps` table. When you move an existing site from billing 0.16 or 0.17 to 0.18 or later, follow billing's [upgrade guide](https://github.com/xtr-dev/payload-billing/blob/main/UPGRADING.md); the entry needs nothing more.

   Billing 0.20 adds three columns to the payments table, for saved payment methods: `recurring_mode`, `recurring_customer_id` and `recurring_mandate_id`. On Postgres and SQLite, a site that moves to 0.20 from an earlier billing version needs a migration for them. Follow the section of billing's [upgrade guide](https://github.com/xtr-dev/payload-billing/blob/main/UPGRADING.md) for the version after 0.19.0. The entry does not use the columns and needs nothing more.

5. Run `payload generate:types`. Your `Payment` type then has `order`.

6. Restrict billing's payments, invoices and refunds, see the next section.

7. If you copied a payment sync from the demo in this repository or from Kiln into your config, remove it. Otherwise the order is updated twice. Payments find their order through the `order` field, not through `metadata.orderId`.

## Keep customers away from payments, invoices and refunds

Who may write billing's payments, invoices and refunds through the API (REST, GraphQL and the admin panel) depends on the billing version:

- Billing 0.17 and later refuse every create, update and delete until you set `access`. In the admin panel the three collections are read-only, also for your admins.
- Billing 0.16 lets every user of your admin users collection create, update and delete them.

In every version, every user of your admin users collection may read all three collections by default.

> [!WARNING]
> When your customers sign in through your admin users collection, give billing's three collections access rules of your own. With billing 0.16, or with the `isAdminCollectionUser` of billing 0.17 and later (the rule of 0.16), a customer could mark a payment `succeeded`, or record a refund that no provider paid. With the default `read`, a customer can see other customers' payments.

This config lets admins read and write, and nobody else:

```typescript
const adminOnly = ({ req }) => req.user?.role === 'admin'
const adminOnlyAccess = { read: adminOnly, create: adminOnly, update: adminOnly, delete: adminOnly }

billingPlugin({
  collections: {
    payments: { access: adminOnlyAccess },
    invoices: { access: adminOnlyAccess },
    refunds: { access: adminOnlyAccess },
  },
})
```

Give `role` field access of its own, so that a user cannot change their own role.

You may leave out an operation that nobody needs, such as `delete` on payments and refunds. Billing 0.17 and later then refuse it. Billing 0.16 then lets every user of your admin users collection do it.

If only your server code and the provider webhooks write billing documents, billing 0.17 and later need no write rules at all. Still set `read` when customers sign in through your admin users collection.

To let customers see their own payments, give `read` a rule that returns a query instead, for example on the customer relation you set in `customerRelationSlug`.

Your checkout code creates payments with the Local API, which runs with full access. Provider webhooks, billing's own endpoints and the refund endpoint of this entry do too, so they keep working.

The entry also protects orders when your rules let customers write, as billing 0.16's defaults and `isAdminCollectionUser` do. It narrows the access rules of billing's payments and refunds collections, yours or billing's defaults, for every user who is not a shop admin (`isAdmin` of `payloadEcommerce`):

- **Payments.** Such a user may update or delete only payments without an `order`, and cannot create one with an `order`. A payment they duplicate never pays an order: depending on the Payload version, the copy has no `order` or the duplicate is refused with `403`.
- **Refunds.** Such a user may update or delete only refunds of payments without an `order`, and cannot create or duplicate a refund of a payment that has one.
- **Invoices.** The `order` field is the only link the entry follows. An invoice linked to a payment, or metadata on the payment, does not change which order the payment pays.

Because these are access rules, they hold for every way Payload offers to write. A refused write answers `403`, and a write by query (bulk) leaves the document out. Code that calls the Local API with full access (the default), such as your checkout, provider webhooks, billing's own endpoints and the refund endpoint below, is not affected.

| Operation | REST | GraphQL | Admin panel |
| --- | --- | --- | --- |
| Create a payment with an `order` | `POST /api/payments`: `403` | `createPayment`: error | through REST |
| Duplicate an order-linked payment | `POST /api/payments/:id/duplicate`: the copy has no `order`, or `403` | `duplicatePayment`: the same | through REST |
| Update an order-linked payment | `PATCH /api/payments/:id`: `403` | `updatePayment`: error | through REST |
| Update order-linked payments by query | `PATCH /api/payments?where=…`: left out | none | through REST |
| Delete an order-linked payment | `DELETE /api/payments/:id`: `403` | `deletePayment`: error | through REST |
| Delete order-linked payments by query | `DELETE /api/payments?where=…`: left out | none | through REST |
| Create a refund of an order-linked payment | `POST /api/refunds`: `403` | `createRefund`: error | through REST |
| Duplicate, update or delete such a refund | `POST …/duplicate`, `PATCH`, `DELETE` by id: `403`; by query: left out. Billing 0.17 and later refuse the copy of a `succeeded` refund with `400` first | `duplicateRefund`, `updateRefund`, `deleteRefund`: error | through REST |

Billing's collections have no drafts, versions or trash, so there are no other write operations. Two hooks stay in place behind the access rules: a payment status change and a refund write by such a user, on anything linked to an order, are refused with a message that says why, and a payment change made by such a user never changes an order.

Payments, invoices and refunds that have nothing to do with an order are left to billing's own access rules.

### Billing staff who are not shop admins

The narrowing applies to everyone the `isAdmin` option of `payloadEcommerce` does not accept, also to staff your billing access rules let in. Such staff:

- keep reading every payment, invoice and refund that your `read` rules allow;
- can still create, change and delete payments and refunds that have no `order`;
- can only read payments that pay an order, and the refunds of those payments.

To let such staff manage order payments, accept them in `isAdmin` of `payloadEcommerce`, which makes them shop admins everywhere in the plugin. To let them refund orders without other admin rights, accept them in the `access` option of `ecommerceBilling` instead; the refund endpoint and the **Refund order** button then work for them.

## Pay for an order

Create the payment with the order in its `order` field and the order's `amountDue` as the amount. Take the amount from the order, never from the browser. Billing and the shop both count in cents, so the amount is the number as it is.

```typescript
const order = await ecommerce.orders.createOrderFromCart({ cartId, orderData })

const payment = await payload.create({
  collection: 'payments',
  data: {
    amount: order.amountDue,
    currency: 'EUR',
    order: order.id,
    provider: 'mollie',
    status: 'pending',
  },
})
// Send the customer to payment.checkoutUrl.
```

For a new order `amountDue` is the `total`. From here on, the provider's webhook changes the payment, and the entry changes the order.

### Pay an order in several payments

A payment may be for less than the order's total, for example a deposit, or a gift card and a card payment. The entry refuses a payment whose `amount` is not a whole number of cents above 0, or is more than the order has left to pay. What is left is the `total`, less what the order's paid payments brought in net of refunds. With `reservePendingPayments: true`, the amounts of the order's other open payments (`pending` or `processing`) are subtracted as well, see [Open payments and retries](#open-payments-and-retries). The refusal is a 400 error that gives the amounts:

```text
The payment amount (5000) is more than order ORD-1797941228612-242726 has left to pay (1500): total 3500, paid 2000 net of refunds. All amounts are in cents: pass the order total as it is, without multiplying it.
```

With `reservePendingPayments: true`, the message also names what open payments hold, for example `paid 0 net of refunds, 2000 held by open payments`.

The check runs when a payment is created with an `order`, and when an update changes its `amount` or its `order`. A write with `SKIP_ORDER_SYNC` in its `context` is not checked. The entry does not compare the payment's `currency`, because orders have none.

### Open payments and retries

The `reservePendingPayments` option decides whether a payment that is still open (`pending` or `processing`) holds its amount.

By default (`false`), an open payment holds nothing. Only payments that succeeded lower what a new payment may be for. A customer who left the payment page and comes back can start a new payment for the whole total, even though the first one is still open. This matters for providers whose payments never expire, such as Stripe payment intents. The cost is that two open payments of one order can both succeed. The order is then paid more than its total: it stays `paid`, its `amountPaid` is above its `total` and its `amountDue` is below 0. The entry does not refund the excess. Find such orders and refund the excess yourself, for example with the [refund endpoint](#refund-an-order) and an `amount`:

```typescript
const { docs: overpaid } = await payload.find({
  collection: 'orders',
  where: { amountDue: { less_than: 0 } },
})
// For each order, refund -order.amountDue cents.
```

With `reservePendingPayments: true`, an open payment holds its amount until it succeeds, fails or is cancelled. Two checkouts that are open at the same time therefore cannot pay more than the total together. The entry locks the order's row while it checks a new payment, so on Postgres and on MongoDB two payments created at the same moment are checked one after the other. On SQLite without transactions (the adapter's default) they are not, and both can pass the check.

```typescript
ecommerceBilling({ reservePendingPayments: true })
```

With the option on, a customer who left the payment page and comes back to pay again cannot start a second payment for the whole amount while the first one is open. Pick one of these:

- Send the customer to the open payment's `checkoutUrl` again.
- Cancel the open payment first, with `SKIP_ORDER_SYNC` so that the order stays `pending`, and then create the new payment:

  ```typescript
  await payload.update({
    collection: 'payments',
    id: openPayment.id,
    data: { status: 'canceled' },
    context: { [SKIP_ORDER_SYNC]: true },
  })
  ```

- Let billing expire the open payment, with billing's `pendingPaymentExpiry` option in the billing versions that have it. An expired payment is cancelled, and that cancels an order that has nothing paid and no other open payment. See the next section.

## What a payment does to its order

When a payment's `status` changes, the entry sums all payments and refunds of its order and writes the order's ledger:

| Field | Value |
| --- | --- |
| `amountPaid` | The sum of the order's payments whose money arrived: `succeeded`, `partially_refunded` and `refunded` |
| `amountRefunded` | The sum of the `succeeded` refunds of those payments. A `refunded` payment counts in full also without refund documents |
| `amountDue` | `total − amountPaid + amountRefunded` |

It does the same when a payment's `amount` or `order` changes without a change of status, for both orders when a payment moves from one to another. It writes the ledger in the request that changed the payment, and so in the same transaction. A refund that succeeds writes the ledger the same way. Because the ledger is summed from every payment, a webhook that is delivered twice writes the same values. The write is conditional on the amounts it read: when the webhook of another payment of the same order changed them in between, the entry sums again.

Then the order changes by what the ledger says:

| What happened | The order is | The order becomes |
| --- | --- | --- |
| Paid net of refunds reaches the `total` | `pending` | `status: processing`, `paymentStatus: paid`. `paymentMethod` is the provider and `paymentId` the provider's id of the payment that completed it. This happens once, however many payments paid the order |
| Paid net of refunds is above 0 and below the `total` | `pending` | `paymentStatus: partially_paid`. `status` stays `pending` |
| A payment `succeeded` | `cancelled` | unchanged, and the payment is refunded. See the next section |
| A payment `succeeded` | any other status | unchanged. The payment is kept. A warning is logged when the order is then paid more than its total |
| A payment becomes `failed` or `canceled` | `pending`, with nothing paid and no other open payment | `status: cancelled`, `paymentStatus: failed` |
| A payment becomes `failed` or `canceled` | `pending`, with something paid or another open payment | unchanged. The rest can be paid with another payment |
| Everything paid is refunded | `paymentStatus: paid`, also when it was cancelled | `status: refunded`, `paymentStatus: refunded` |
| Everything paid is refunded | `pending` and `partially_paid` | `status: refunded`, `paymentStatus: refunded` |
| Everything paid is refunded | `cancelled`, and `paymentStatus` is not `paid` | `paymentStatus: refunded`; `status` stays `cancelled` |

A partial refund changes only `amountRefunded` and `amountDue`. A paid order stays `paid` and keeps its stock, because the plugin releases stock for whole orders only.

A refund of everything an order paid that is `shipped` or `delivered` also makes the order `refunded`, and its stock goes back on sale. If the goods do not come back, correct the stock yourself.

Stock and coupon use follow the order's `status`, as they always do. A `cancelled` or `refunded` order gives them back once, however many payment updates arrive. See [Stock](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/stock.md).

The ledger is written straight to the database, without the order's hooks. The status changes in the table above go through `payload.update`, so your own hooks on the orders collection see them, and see the change to `paid` once. With the entry, only billing's payments and refunds set the ledger: an order you mark `paid` yourself keeps `amountPaid` as it was. Record such a payment as a billing payment instead, for example with the test provider or a manual provider of your own.

To find the orders that still have something to pay, query `amountDue`:

```typescript
const { docs } = await payload.find({
  collection: 'orders',
  where: { and: [{ amountDue: { greater_than: 0 } }, { paymentStatus: { equals: 'partially_paid' } }] },
})
```

A refunded order owes its `total` again by this sum, so filter on `paymentStatus` or `status` as well.

To change a payment without touching its order, set the context key `SKIP_ORDER_SYNC` on the write:

```typescript
import { SKIP_ORDER_SYNC } from '@xtr-dev/payload-ecommerce/billing'

await payload.update({ collection: 'payments', id, data: { status: 'failed' }, context: { [SKIP_ORDER_SYNC]: true } })
```

The ledger of that order is written again at the next status change of one of its payments.

## A payment for a cancelled order

An order can be cancelled while its customer is still paying. For example, a job of yours cancels orders that stayed unpaid for an hour. The order's stock is then for sale again, so the order cannot be delivered. When its payment succeeds after that, the entry refunds the payment in full.

The payment and the cancel can also happen at the same moment. The entry marks an order paid only if the order is still `pending` at that moment, checked and written as one database statement. Otherwise the payment is refunded.

An order that becomes `cancelled` while it has a `succeeded` payment, and while its stored `paymentStatus` is not `paid`, was cancelled without knowing about that payment, so that payment is refunded as well. This includes the payments of an order that was `partially_paid`: the order cannot be delivered, so what was paid goes back. A cancel of an order that shows as paid refunds nothing: refund it with the endpoint.

The refund starts after the payment's new status is committed, never inside the request's transaction. `refundPayment` of billing needs this: it stores its refund before it asks the provider for the money. On a database without transactions the status is stored already, and the refund starts at once.

The refund uses the idempotency key `late-payment-<payment id>`, so a webhook that arrives twice refunds once. A refund that fails is logged as an error. With Mollie or the test provider, the cause can be temporary, such as the provider being unreachable: retry it from the payment in the admin panel. With Stripe it always fails, because billing cannot refund through Stripe. Refund the payment in Stripe's dashboard instead, as described in the next section.

## Refund a Stripe order

Billing cannot refund through Stripe, so the entry cannot either. For a late Stripe payment, and for any Stripe order that you want to refund:

1. In the Stripe dashboard, open the payment (its id is the payment's `providerId`, `pi_...`) and refund it.
2. Stripe sends the `charge.refunded` event to billing's webhook. Billing sets the payment to `refunded`. This needs the Stripe provider's `webhookSecret`.
3. The entry then updates the order as for any refunded payment. When this was the order's only payment, a paid order becomes `status: refunded` and `paymentStatus: refunded`, and gives back its stock and coupon use. A cancelled order that was not paid gets `paymentStatus: refunded` and stays `cancelled`.

A refund made in Stripe's dashboard creates no document in billing's refunds collection. A payment refunded in full counts as refunded in the ledger without one. A partial refund does not: billing sets the payment to `partially_refunded`, but without a refund document the entry does not know the amount, and `amountRefunded` stays as it was. Record the refund from your own code as described in billing's [Record a refund made elsewhere](https://github.com/xtr-dev/payload-billing/blob/main/docs/refunds.md#record-a-refund-made-elsewhere), and the ledger counts it.

## Cancel a paid order

Cancelling an order that is paid does not refund it by itself. The order gives back its stock and coupon use, but its `paymentStatus` stays `paid` and the money stays with the provider.

To return the money, refund the order after you cancel it:

- In the admin panel, open the order and select **Refund order** in the sidebar.
- From code or another system, call `POST /api/orders/:id/refund`, described below.

When the refund succeeds, the payment becomes `refunded`, and the order's status and `paymentStatus` both become `refunded`.

## Refund an order

`POST /api/orders/:id/refund` refunds an order through billing's `refundPayment`. Without a body it refunds everything the order paid net of refunds. With a JSON body it refunds part of it:

```json
{ "amount": 2500 }
```

`amount` is in cents, a whole number above 0 and at most `amountPaid − amountRefunded`. The order's paid payments are refunded newest first, each for what is left of it, until the amount is covered. Of an order paid with 2000 and then 1500, a refund of 2500 refunds the 1500 payment in full and 1000 of the 2000 one.

A successful call answers `200`:

```json
{
  "refunds": [
    { "id": 12, "payment": 8, "amount": 1500, "status": "succeeded", "failureReason": null },
    { "id": 13, "payment": 7, "amount": 1000, "status": "succeeded", "failureReason": null }
  ],
  "order": { "amountDue": 2500, "amountPaid": 3500, "amountRefunded": 2500, "paymentStatus": "paid", "status": "processing" }
}
```

A refund's `status` can also be `processing` or `pending`, when the provider has not finished. The ledger and the order change when the provider reports the refund as done. A refund of everything makes the order `refunded`, and it gives back its stock and coupon use. A partial refund leaves the order's status as it is.

The refund stops at the first payment that billing refuses, such as a Stripe payment, or whose refund fails. What was refunded before it stays refunded, and the ledger counts it. The answer is `400`, with the refunds that were made and an `error` that names the payment and the amounts:

```text
Payment 7 (stripe) could not be refunded through billing: Provider "stripe" cannot issue refunds; create the refund with the provider's refund id (providerId) to record one made elsewhere, or mark it manual to keep it as a record only. 1500 of 3500 cents were refunded; 2000 cents were not. Refund the rest with the provider, or try again.
```

| Status | When |
| --- | --- |
| `403` | Nobody is signed in, or the `access` option refuses the user |
| `404` | There is no order with this id |
| `409` | The order has no paid payment, its payments were refunded in full some other way, or another refund of a payment is in progress. Try again in a moment for the last case |
| `400` | `amount` is not a whole number above 0 or is more than is left to refund, or billing refused a refund or a refund failed. The `error` field says which |

Without an amount, each payment has its own idempotency key, `order-<order id>-payment-<payment id>`. A second call for the same order, also a double click, returns the same refunds and refunds nothing more. A refund that failed does not block a new one: when the refund under a key had failed before the call, the endpoint tries again under the next key, `order-<order id>-payment-<payment id>-attempt-2` and so on.

With an amount, the key of each refund is made from the amount and from what the payment had refunded when the call started. A double click therefore refunds once. The same call made again after the first one finished refunds again. A refund under such a key that failed is tried again under the next key, as without an amount. To make a partial refund safe to repeat, pass your own key, such as the id of a support ticket:

```json
{ "amount": 2500, "idempotencyKey": "ticket-4711" }
```

A second call with the same `idempotencyKey` and `amount` returns the refunds of the first, and refunds only what the first call did not reach because it stopped. A refund under your key that failed stays failed: pass a new key to try again.

### Refund from your own code

`refundOrder` does the same as the endpoint, without the access check:

```typescript
import { refundOrder } from '@xtr-dev/payload-ecommerce/billing'

const result = await refundOrder(payload, { orderId: order.id, amount: 2500, idempotencyKey: 'ticket-4711' })
if (result.status !== 200) {
  payload.logger.warn(result.error)
}
```

It returns the body of the endpoint's answer with its `status`. It throws when `ecommerceBilling()` is not in your Payload config.

### The Refund order button

On an order whose `paymentStatus` is `paid` or `partially_paid`, also a cancelled one, the sidebar shows **Refund order** to users who may refund it. The button refunds everything the order paid. The button asks the endpoint first: `GET /api/orders/:id/refund` answers `{ "allowed": true }` or `{ "allowed": false }`, decided by the same `access` rule. The button asks for confirmation, calls the endpoint and reloads the page.

### Who may refund

By default, only the shop admins of the `isAdmin` option of `payloadEcommerce` may refund. This holds also when your orders access lets customers update their own orders.

To decide differently, pass `access`. It receives the request and the order, read without access control:

```typescript
ecommerceBilling({
  access: ({ req }) => req.user?.role === 'admin' || req.user?.role === 'support',
})
```

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `access` | `isAdmin` of `payloadEcommerce` | `({ req, order }) => boolean`. Who may call the refund endpoint and see the button |
| `refundsCollection` | `'refunds'` | The slug of billing's refunds collection. Set it when you gave billing another one through `collections.refunds` |
| `paymentsCollection` | `'payments'` | The slug of billing's payments collection. Set it when you gave billing another one through `collections.payments` |
| `reservePendingPayments` | `false` | Whether an open (`pending` or `processing`) payment holds its amount, so that no other payment of the order may be created for it. See [Open payments and retries](#open-payments-and-retries) |
| `disabled` | `false` | Keeps the `order` field and the button's place, so the schema does not change, but adds no hook and no endpoint |

The slug of the orders collection is read from `payloadEcommerce()`, also when you renamed it.

## Limits

- A payment for an order is for at most what the order has left to pay, see [Pay an order in several payments](#pay-an-order-in-several-payments). By default, open payments do not count, so two of them can both succeed and overpay the order. With `reservePendingPayments: true` on SQLite without transactions, two payments created at the same moment can both pass that check.
- The entry does not compare a payment's `currency` with the order, because orders have none.
- A payment that succeeds for an order that is already paid is kept and logged, not refunded. The order's `amountDue` is then negative.
- A partial refund made outside billing, such as one in Stripe's dashboard, counts in the ledger only once you record it as a refund document.
- The entry does not change invoices. Void an invoice of a failed payment yourself if you use them.
