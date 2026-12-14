# Connecting payments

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

A direct create trusts the caller with `items[].price`, `items[].total`, `subtotal`, `shipping`, a manual `discount` and, without the `calculateTax` option, `tax`. Each line needs `product`, `quantity`, `price` and `total`, and the order needs `subtotal`.

The plugin checks the variant names, refuses a line without a variant for a product that has variants, checks the stock, applies a `coupon`, takes the stock, and sets `total`, `orderNumber` and `accessToken` itself.

The demo in this repository wires this up with [@xtr-dev/payload-billing](https://github.com/xtr-dev/payload-billing): a Payload collection hook on the payments collection in [`dev/payload.config.ts`](https://github.com/xtr-dev/payload-ecommerce/blob/main/dev/payload.config.ts) copies the payment status to the order.
