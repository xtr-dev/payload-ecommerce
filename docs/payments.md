# Connecting payments

The plugin stores `paymentStatus`, `paymentMethod` (free text) and `paymentId` (free text, for your payment provider's transaction id) on an order and never sets them itself. Update the order with the Local API.

If you take payments with [@xtr-dev/payload-billing](https://plugins.xtr.dev/billing/), use the [`@xtr-dev/payload-ecommerce/billing` entry](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/billing.md) instead of steps 3 to 5. It is the supported and tested way to connect payments. It claims the order inside the request that changed the payment, refunds a late payment through billing and adds a refund button to orders.

Steps 3 to 5 are an outline for another provider, and are not part of the plugin's tests. Every write of `status` and `paymentStatus` in the outline is conditional on the state that the code expects at that moment. That handles the races listed under [Which races the outline handles](#which-races-the-outline-handles), but not every race. Test it with your provider before you rely on it.

The code in steps 3 to 5 uses `claimUpdate` from [@xtr-dev/payload-tx](https://github.com/xtr-dev/payload-tx). The shop depends on that package, but your code can only import it once it is a dependency of your own project:

```bash
pnpm add @xtr-dev/payload-tx
```

A typical flow:

1. **Checkout.** Call `createOrderFromCart`. The order's `status` and `paymentStatus` are both `pending`, and the order holds its stock and coupon use from this moment.
2. **Start the payment** for `order.total` with your payment provider. The total is in cents, the unit most providers take. Take the amount from the order, not from the browser. Put the order's id in the payment's metadata and store the provider's id on the order as `paymentId`.
3. **Webhook.** In the route your payment provider calls, verify the provider's signature and read the order id from the metadata. Then move the order out of `pending` in two steps:

   - A claim: one conditional database statement that changes `status` only if the order is still `pending`, and returns whether it did. A read followed by an update lets a repeated event, or a cancel that runs at the same moment, overwrite an order that has moved on.
   - A completion: a second conditional statement that sets `paymentStatus` only if the order still has the claimed `status` and `paymentStatus: 'pending'`. A refund, a cancel or a shipment that happened between the two steps then wins, and the completion changes nothing.

   `claimUpdate` writes to the database directly and runs no hooks. The order's hooks give back the stock and the coupon use of a cancelled order on any Local API update of it, so after a cancel the code runs an empty update for that.

   A claimed order whose completion did not run, because the process stopped between the two steps, still has `paymentStatus: 'pending'`. The code finishes such an order when the event is delivered again, and step 5 finishes it when no event comes.

   ```typescript
   import { claimUpdate } from '@xtr-dev/payload-tx'

   type Outcome = 'cancelled' | 'processing'

   // What `paymentStatus` becomes for each outcome
   const PAYMENT_STATUS = { cancelled: 'failed', processing: 'paid' } as const

   // Moves a pending order to `status`, and returns whether it did
   const claim = (orderId: number | string, status: Outcome) =>
     claimUpdate(payload, { collection: 'orders', id: orderId, onlyIf: { status: 'pending' }, set: { status } })

   // Gives back the stock and coupon use of a cancelled order. The order's hooks do that on any
   // update of a cancelled order, once, and the update is skipped when the order holds nothing.
   const releaseHeld = async (orderId: number | string) => {
     const order = await payload.findByID({ collection: 'orders', id: orderId, depth: 0 })
     if (order.status === 'cancelled' && (order.inventoryReduced || order.couponUsageCounted)) {
       await payload.update({ collection: 'orders', id: orderId, data: {} })
     }
   }

   // Sets `paymentStatus` after a claim, only while the order still has the claimed `status` and
   // `paymentStatus: 'pending'`. Returns whether it did.
   const complete = async (orderId: number | string, status: Outcome) => {
     const done = await claimUpdate(payload, {
       collection: 'orders',
       id: orderId,
       onlyIf: { paymentStatus: 'pending', status },
       set: { paymentStatus: PAYMENT_STATUS[status] },
     })
     if (status === 'cancelled') {
       await releaseHeld(orderId)
     }
     return done
   }

   // Refunds a payment that arrived for a cancelled order. `refundPayment` is your own function
   // that refunds through your provider.
   const refundLatePayment = async (order: { id: number | string; paymentId?: null | string }) => {
     await refundPayment(order.paymentId)
     await claimUpdate(payload, {
       collection: 'orders',
       id: order.id,
       onlyIf: { status: 'cancelled' },
       set: { paymentStatus: 'refunded' },
     })
     await releaseHeld(order.id)
   }

   // `orderId` and `paid` come from the webhook's verified payload. `paid` is false for a
   // failed or expired payment.
   const status: Outcome = paid ? 'processing' : 'cancelled'
   if (await claim(orderId, status)) {
     await complete(orderId, status)
   } else {
     const order = await payload.findByID({ collection: 'orders', id: orderId, depth: 0 })
     if (order.status === status && order.paymentStatus === 'pending') {
       // An earlier delivery of this event claimed the order and stopped before the completion
       await complete(orderId, status)
     } else if (paid && order.status === 'cancelled' && order.paymentStatus !== 'refunded') {
       // Paid after the order was cancelled, and its stock is released. Refund the payment.
       await refundLatePayment(order)
     }
     // Any other case is a repeated event for an order that is finished. Nothing changes.
   }
   ```

   Send the confirmation email when `complete(orderId, 'processing')` returns `true`, or queue a job there that sends it. See [The payment ledger](#the-payment-ledger) for the update to run there as well.

   Give the refund the payment's id as an idempotency key, if your provider takes one. Two copies of a late event that arrive together then refund once, and so does an event that is delivered again after the process stopped between the refund and the update.

4. **Abandoned orders.** A customer who closes the payment page leaves a `pending` order that keeps its stock. Nothing expires such orders. Cancel them from your own scheduled job, with `claim` and `complete` from step 3, so that a payment that arrives during the job wins or loses as a whole:

   ```typescript
   const cutoff = new Date(Date.now() - 60 * 60 * 1000).toISOString() // older than one hour
   const where = { status: { equals: 'pending' }, paymentStatus: { equals: 'pending' }, createdAt: { less_than: cutoff } }
   const { docs } = await payload.find({ collection: 'orders', depth: 0, limit: 100, where })
   for (const order of docs) {
     if (await claim(order.id, 'cancelled')) {
       await complete(order.id, 'cancelled')
     }
   }
   ```

   An order that was paid after the `find` is `processing` by the time of its claim, so the job leaves it alone. A payment that arrives after the claim finds the order cancelled, and the webhook in step 3 refunds it.

5. **Recover claimed orders.** In the same scheduled job, finish the orders that a claim moved and whose completion did not run. They are the orders that are `cancelled` or `processing` with `paymentStatus: 'pending'`. `isPaidAtProvider` is your own function that asks your provider for the payment's status:

   ```typescript
   const unfinished = (status: Outcome) =>
     payload.find({
       collection: 'orders',
       depth: 0,
       limit: 100,
       where: { status: { equals: status }, paymentStatus: { equals: 'pending' } },
     })

   for (const order of (await unfinished('cancelled')).docs) {
     if (order.paymentId && (await isPaidAtProvider(order.paymentId))) {
       await refundLatePayment(order)
     } else {
       await complete(order.id, 'cancelled')
     }
   }
   for (const order of (await unfinished('processing')).docs) {
     if (order.paymentId && (await isPaidAtProvider(order.paymentId))) {
       await complete(order.id, 'processing')
     }
   }
   ```

   A payment is finished only after your provider confirms it, because an order can also be `processing` without a payment, for example when someone sets it in the admin panel. A cancelled order whose payment went through, such as an order cancelled in the admin panel while the customer paid, is refunded. Any other cancelled order gets `paymentStatus: 'failed'`.

   The `find` and the completion are separate steps. When the order changes in between, for example because someone cancels or ships it, the completion's condition no longer holds and it changes nothing.

> **Stock and coupon use follow `status`, never `paymentStatus`.** Setting `status` to `cancelled` or `refunded` through the Local API, the REST API or the admin panel releases them, once. Setting only `paymentStatus` to `failed` or `refunded` releases nothing. `claimUpdate` runs no hooks, so a claim to `cancelled` releases nothing until the update in `releaseHeld` runs.

### Which races the outline handles

These cases were run against the plugin with the code above, each paused before a completion, on SQLite without transactions and on MongoDB with transactions:

- A cancel claims the order and stops. A payment then arrives and is refunded. The cancel resumes, and the order stays `refunded`.
- The step 5 sweep reads a `processing` order and waits for the provider. Meanwhile someone cancels or ships the order. The sweep's completion changes nothing, and the cancelled order's stock stays released.
- Two copies of the same event, and a cancel that is redelivered, change the stock once.

Races that remain:

- The empty update in `releaseHeld` is a Payload update: it reads the order and writes all of its fields back. A change made by someone else between that read and that write is lost. The update runs only while the order still holds stock or a coupon use.
- An order that someone sets back from `cancelled` to `processing` holds no stock, whatever the code does. The plugin does not take the stock or count the coupon use again.
- A refund that your provider refuses leaves the order `cancelled` with its `paymentStatus` unchanged. Retry it, or refund in your provider's dashboard and set `paymentStatus: 'refunded'` yourself.

A payment for an order that is already cancelled is always refunded. The customer can then order again with a new cart. Do not set such an order back to `processing`, and do not create a paid copy of it: the copy would be priced again, without the old discount or coupon, and could ask for a different total than the customer paid.

The demo in this repository wires this up with [@xtr-dev/payload-billing](https://github.com/xtr-dev/payload-billing): a Payload collection hook on the payments collection in [`dev/payload.config.ts`](https://github.com/xtr-dev/payload-ecommerce/blob/main/dev/payload.config.ts) copies the payment status to the order.

## The payment ledger

Orders have three amounts in cents that record what was paid: `amountPaid`, `amountRefunded` and `amountDue` (`total − amountPaid + amountRefunded`). Without the `./billing` entry, the plugin sets `amountPaid` and `amountRefunded` from `paymentStatus` on every Payload write that changes it, and on any write of an order that has nothing recorded yet. `paid` records the `total` as paid, and `refunded` records it as paid and refunded. The field reference is in [The payment ledger](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md#the-payment-ledger).

`claimUpdate` runs no hooks, so the completion in step 3 leaves the ledger empty. Where `complete(orderId, 'processing')` returns `true`, run an update without data, which runs the hooks and records the total as paid:

```typescript
if (await complete(orderId, 'processing')) {
  await payload.update({ collection: 'orders', id: orderId, data: {} })
}
```

Until it runs, `amountDue` of a paid order is its `total`. Any later update of the order through Payload fills the ledger as well.

To take an order in several payments with your own provider, set `paymentStatus: 'partially_paid'` and write `amountPaid` with the Local API in the same update. The plugin does not check those amounts against the total, and it marks the order paid only when you set `paymentStatus: 'paid'`. With billing, the `./billing` entry does all of this, see [Pay an order in several payments](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/billing.md#pay-an-order-in-several-payments).
