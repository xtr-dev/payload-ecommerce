# Connecting payments

The plugin stores `paymentStatus`, `paymentMethod` (free text) and `paymentId` (free text, for your payment provider's transaction id) on an order and never sets them itself. Update the order with the Local API.

If you take payments with [@xtr-dev/payload-billing](https://plugins.xtr.dev/billing/), use the [`@xtr-dev/payload-ecommerce/billing` entry](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/billing.md) instead of steps 3 to 5. It claims the order in the same way inside the request that changed the payment, refunds a late payment through billing and adds a refund button to orders.

The code in steps 3 to 5 uses `claimUpdate` from [@xtr-dev/payload-tx](https://github.com/xtr-dev/payload-tx). The shop depends on that package, but your code can only import it once it is a dependency of your own project:

```bash
pnpm add @xtr-dev/payload-tx
```

A typical flow:

1. **Checkout.** Call `createOrderFromCart`. The order's `status` and `paymentStatus` are both `pending`, and the order holds its stock and coupon use from this moment.
2. **Start the payment** for `order.total` with your payment provider. Take the amount from the order, not from the browser. Put the order's id in the payment's metadata and store the provider's id on the order as `paymentId`.
3. **Webhook.** In the route your payment provider calls, verify the provider's signature and read the order id from the metadata. Then move the order out of `pending` in two writes:

   - A claim: one conditional database statement that changes `status` only if the order is still `pending`, and returns whether it did. A read followed by an update lets a repeated event, or a cancel that runs at the same moment, overwrite an order that has moved on.
   - An update through the Local API. `claimUpdate` writes to the database directly and runs no hooks, so this update does the rest: it sets `paymentStatus`, and for a cancel its hooks give back the stock and the coupon use.

   A claimed order whose update did not run, because the process stopped between the two writes, still has `paymentStatus: 'pending'`. The code finishes such an order when the event is delivered again, and step 5 finishes it when no event comes.

   ```typescript
   import { claimUpdate } from '@xtr-dev/payload-tx'

   // What the update after a claim writes
   const finish = {
     cancelled: { paymentStatus: 'failed', status: 'cancelled' },
     processing: { paymentStatus: 'paid', status: 'processing' },
   } as const

   type Outcome = keyof typeof finish

   // Moves a pending order to `status`, and returns whether it did
   const claim = (orderId: number | string, status: Outcome) =>
     claimUpdate(payload, { collection: 'orders', id: orderId, onlyIf: { status: 'pending' }, set: { status } })

   // The update after the claim, with the order's hooks
   const complete = (orderId: number | string, status: Outcome) =>
     payload.update({ collection: 'orders', id: orderId, data: finish[status] })

   // `orderId` and `paid` come from the webhook's verified payload. `paid` is false for a
   // failed or expired payment. `refundPayment` is your own function that refunds through your
   // provider.
   const status: Outcome = paid ? 'processing' : 'cancelled'
   if (await claim(orderId, status)) {
     await complete(orderId, status)
   } else {
     const order = await payload.findByID({ collection: 'orders', id: orderId, depth: 0 })
     if (order.status === status && order.paymentStatus === 'pending') {
       // An earlier delivery of this event claimed the order and stopped before the update
       await complete(orderId, status)
     } else if (paid && order.status === 'cancelled' && order.paymentStatus !== 'refunded') {
       // Paid after the order was cancelled, and its stock is released. Refund the payment.
       await refundPayment(order.paymentId)
       await payload.update({ collection: 'orders', id: orderId, data: { paymentStatus: 'refunded' } })
     }
     // Any other case is a repeated event for an order that is finished. Nothing changes.
   }
   ```

   Send the confirmation email after `complete(orderId, 'processing')`, or queue a job there that sends it. Any update of a cancelled order gives back what the order still holds, once, so the refund branch also releases the stock of an order whose cancel stopped after the claim.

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

5. **Recover claimed orders.** In the same scheduled job, finish the orders that a claim moved and whose update did not run. They are the orders that are `cancelled` or `processing` with `paymentStatus: 'pending'`. A cancel is finished as it is. A payment is finished only after your provider confirms it, because an order can also be `processing` without a payment, for example when someone sets it in the admin panel. `isPaidAtProvider` is your own function that asks your provider for the payment's status:

   ```typescript
   const unfinished = (status: Outcome) =>
     payload.find({
       collection: 'orders',
       depth: 0,
       limit: 100,
       where: { status: { equals: status }, paymentStatus: { equals: 'pending' } },
     })

   for (const order of (await unfinished('cancelled')).docs) {
     await complete(order.id, 'cancelled')
   }
   for (const order of (await unfinished('processing')).docs) {
     if (order.paymentId && (await isPaidAtProvider(order.paymentId))) {
       await complete(order.id, 'processing')
     }
   }
   ```

   The job can run while a webhook is between its two writes. Both then make the same update, and the stock and coupon use are given back once. An order that someone cancelled in the admin panel before it was paid also matches, and gets `paymentStatus: 'failed'`.


> **Stock and coupon use follow `status`, never `paymentStatus`.** Setting `status` to `cancelled` or `refunded` releases them, once. Setting only `paymentStatus` to `failed` or `refunded` releases nothing.

**A payment for an order that is already cancelled.** The plugin does not stop you from setting a cancelled order back to `processing`, but it does not take the stock or count the coupon use again, so that order would hold nothing. That is why the webhook code in step 3 claims the order while it is `pending`. Refund the payment, or create a new order for the same lines, which checks and takes the stock again and is rejected when the stock is gone:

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

A direct create trusts the caller with `items[].price`, `items[].total`, `subtotal`, `shipping`, a manual `discount` and, without the `calculateTax` option, `tax`. Each line needs `product`, `quantity`, `price` and `total`, and the order needs `subtotal`.

The plugin checks the variant names, refuses a line without a variant for a product that has variants, checks the stock, applies a `coupon`, takes the stock, and sets `total`, `orderNumber` and `accessToken` itself.

The demo in this repository wires this up with [@xtr-dev/payload-billing](https://github.com/xtr-dev/payload-billing): a Payload collection hook on the payments collection in [`dev/payload.config.ts`](https://github.com/xtr-dev/payload-ecommerce/blob/main/dev/payload.config.ts) copies the payment status to the order.
