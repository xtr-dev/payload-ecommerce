# Coupons

A coupon has a `code`, a `type` (`percentage`, `fixed` or `freeShipping`) and a `value`: the percentage, or the fixed amount in cents. `minPurchase` and `maxDiscount` are in cents too. Create one in the admin panel or in server code:

```typescript
await payload.create({
  collection: 'coupons',
  data: { code: 'WELCOME10', type: 'percentage', value: 10, maxDiscount: 2000, minPurchase: 5000, status: 'active' },
})
// 10% off orders of 50.00 or more, at most 20.00 off. `value` is a percentage here.
// `{ type: 'fixed', value: 500 }` takes 5.00 off: the value of a fixed coupon is in cents.
// A coupon's status is 'active' by default. It is passed here because your generated types require it.
```

A coupon is applied when an order is created with it: pass the code the customer typed as `orderData.couponCode`. The plugin checks the coupon's status and dates, its usage limits, the minimum purchase and its product and category restrictions, and rejects the order when one fails.

Otherwise it sets the order's `discount`, never to more than the subtotal, or sets `shipping` to 0 for a `freeShipping` coupon. A `discount` passed together with a coupon is ignored. The coupon's `usageCount` goes up by one, and down again when the order is cancelled or refunded. The other fields and the checks in order are under [Coupon fields](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md#coupon-fields).

To show the discount before the order exists, run the same checks with `ecommerce.coupons.validateCoupon({ code, cartTotal, userId, productIds, categoryIds })`. From a cart that `getCart` returned, pass:

- `cartTotal`: the cart's `subtotal`.
- `userId`: the id of the signed-in customer. Leave it out for a guest.
- `productIds`: the `product.id` of each line.
- `categoryIds`: the ids in `product.categories` of each line.

It returns `{ valid: true, code, type, value, discount, freeShipping }` for a coupon that can be used (a `freeShipping` coupon has no `value`), and `{ valid: false, code, reason, error, discount: 0, freeShipping: false }` for one that cannot.

`discount` is the amount the coupon takes off this cart. `reason` says why a coupon is not valid, and is one of the `coupon` reasons under [When an order is rejected](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/order-rejections.md). With the reason `min_purchase` the result also has `minPurchase`.

The result holds nothing else about the coupon, so a route can answer the browser with it. Server code that needs the coupon document passes `{ fullDocument: true }` as the second argument and gets it as `coupon`.
