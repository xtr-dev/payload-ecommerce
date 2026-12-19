# Connecting payments

The plugin stores `paymentStatus`, `paymentMethod` (free text) and `paymentId` (free text, for your payment provider's transaction id) on an order and never sets them itself. Update the order with the Local API.

If you take payments with [@xtr-dev/payload-billing](https://plugins.xtr.dev/billing/), use the [`@xtr-dev/payload-ecommerce/billing` entry](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/billing.md) instead of steps 3 and 4. It claims the order in the same way inside the request that changed the payment, refunds a late payment through billing and adds a refund button to orders.

The code in steps 3 and 4 uses `claimUpdate` from [@xtr-dev/payload-tx](https://github.com/xtr-dev/payload-tx). The shop depends on that package, but your code can only import it once it is a dependency of your own project:

```bash
pnpm add @xtr-dev/payload-tx
```

A typical flow:

1. **Checkout.** Call `createOrderFromCart`. The order's `status` and `paymentStatus` are both `pending`, and the order holds its stock and coupon use from this moment.
2. **Start the payment** for `order.total` with your payment provider. Take the amount from the order, not from the browser. Put the order's id in the payment's metadata and store the provider's id on the order as `paymentId`.
3. **Webhook.** In the route your payment provider calls, verify the provider's signature and read the order id from the metadata. Then move the order out of `pending` with a claim: one conditional database statement that changes the order only if it is still `pending`, and returns whether it did. A read followed by an update lets a repeated event, or a cancel that runs at the same moment, overwrite an order that has moved on. This is also the place to send the confirmation email, or to queue a job that sends it.

   ```typescript
   import { claimUpdate } from '@xtr-dev/payload-tx'

   // `orderId` and `paid` come from the webhook's verified payload. `refundPayment` is your own
   // function that refunds through your provider.
   const claim = (status: 'cancelled' | 'processing') =>
     claimUpdate(payload, { collection: 'orders', id: orderId, onlyIf: { status: 'pending' }, set: { status } })

   if (paid) {
     if (await claim('processing')) {
       await payload.update({ collection: 'orders', id: orderId, data: { paymentStatus: 'paid', status: 'processing' } })
     } else {
       const order = await payload.findByID({ collection: 'orders', id: orderId, depth: 0 })
       if (order.status === 'cancelled' && order.paymentStatus !== 'refunded') {
         // Paid after the order was cancelled (step 4), and its stock is released. Refund the payment.
         await refundPayment(order.paymentId)
         await payload.update({ collection: 'orders', id: orderId, data: { paymentStatus: 'refunded' } })
       }
       // Any other status: a repeated event for an order that is paid already. Nothing changes.
     }
   } else if (await claim('cancelled')) {
     // Failed or expired. The update runs the hooks that give back the stock and the coupon use.
     await payload.update({ collection: 'orders', id: orderId, data: { paymentStatus: 'failed', status: 'cancelled' } })
   }
   // A "failed" or "expired" event for an order that is no longer pending changes nothing.
   ```

   `claimUpdate` writes to the database directly and runs no hooks, so the `payload.update` after it does the rest: it sets `paymentStatus`, and for a cancel it releases the stock and the coupon use. If the process stops between the two calls, the order keeps the claimed `status` without the rest. Updating a cancelled order again with `status: 'cancelled'` releases what it still holds, once.

   Give the refund the payment's id as an idempotency key, if your provider takes one, so that two copies of a late event that arrive together do not refund twice.

4. **Abandoned orders.** A customer who closes the payment page leaves a `pending` order that keeps its stock. Nothing expires such orders. Cancel them from your own scheduled job, with the same claim, so that a payment that arrives during the job wins or loses as a whole:

   ```typescript
   import { claimUpdate } from '@xtr-dev/payload-tx'

   const cutoff = new Date(Date.now() - 60 * 60 * 1000).toISOString() // older than one hour
   const where = { status: { equals: 'pending' }, paymentStatus: { equals: 'pending' }, createdAt: { less_than: cutoff } }
   const { docs } = await payload.find({ collection: 'orders', depth: 0, limit: 100, where })
   for (const order of docs) {
     const claimed = await claimUpdate(payload, { collection: 'orders', id: order.id, onlyIf: { status: 'pending' }, set: { status: 'cancelled' } })
     if (claimed) {
       // Runs the hooks that give back the stock and the coupon use.
       await payload.update({ collection: 'orders', id: order.id, data: { status: 'cancelled' } })
     }
   }
   ```

   An order that was paid after the `find` is `processing` by the time of its claim, so the job leaves it alone. A payment that arrives after the claim finds the order cancelled, and the webhook in step 3 refunds it.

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
