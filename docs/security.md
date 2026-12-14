# Security

Read this before you connect the helpers to a browser. [Checkout](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/checkout.md) applies every rule below in one example.

- **The helpers do not check whose cart or order an id is.** They act on whatever `cartId`, `orderId`, `userId` or `sessionId` they get. Ids are sequential numbers on Postgres and SQLite, so a `cartId` taken from a request body lets a customer change someone else's cart.

  Find the cart with `getCart` from the signed-in user or from your own session cookie. Where a cart id does come from a request, pass `owner`.
- **A guest `sessionId` is the only key to a guest cart.** Make it an unguessable random value, such as `crypto.randomUUID()`, and keep it in an `httpOnly` cookie.
- **Build `orderData` in server code.** `createOrderFromCart` prices the lines from the products and computes the subtotal itself. It stores `tax`, `shipping`, `discount`, `status` and `paymentStatus` as given, so values copied from a request body let a customer order with free shipping or as `paid`. Passing `overrideAccess: false` does not change this: the order is still created with full access.
- **Know which results are made for the customer.** Three kinds of result can be sent as they are to the customer they belong to: a cart from a cart helper, the result of `validateCoupon`, and an order from an order helper. A cart or an order still has to be the customer's own, which the first rule covers.

  An order result includes the order's `accessToken` on purpose: it goes to the customer who placed the order and to nobody else. Everything else is a stored document, and you pick the fields you send:
  - Anything a helper returns with `fullDocument: true`: the cart with its `sessionId`, the whole `user` document and whole products, or the whole coupon with its usage count and limits. Never set the option from a request.
  - Products from `getProducts` and `getProduct`, with their stock numbers, SKUs and every field you added. An `active` product is public through REST in full anyway (see [Showing products](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/products.md)), so this matters once you close that read or pass `allowAnyStatus: true`.
  - Coupons from `findCouponByCode`, `incrementCouponUsage` and `decrementCouponUsage`.
  - Documents you read with `payload.find` and the other Local API calls.
- **A product that has variants is ordered as one of them.** A line without a variant for such a product is rejected with `{ type: 'line', reason: 'variant_required' }` wherever it enters a cart or an order: the helpers, the Local API, REST, GraphQL and the admin panel.

  The rejection lists the variants as `variantChoices`, so a storefront can ask the customer which one they want. A shop that also sells the product itself, at the product's `price` and from the product's stock, sets the option `allowLinesWithoutVariant: true`. See [When an order is rejected](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/order-rejections.md).
- **Quantities are whole numbers.** A quantity that is not a whole number of at least 1 is rejected with `{ type: 'line', reason: 'invalid_quantity' }` wherever a cart or an order is saved: the helpers, the Local API, REST, GraphQL and the admin panel. A shop that sells by weight or length sets the option `allowFractionalQuantities: true`. See [Quantities](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/quantities.md).
- **Keep order creation closed.** The access rules let only shop admins create orders through REST or GraphQL, because the caller of a create decides the prices. Keep it that way if you change the rules.
- **The default `isAdmin` trusts the fields `role` and `roles`.** It accepts a user of any auth collection, not only of `userCollection`, whose `role` is `'admin'` or whose `roles` array contains `'admin'`. Every auth collection that has one of these two fields needs field access on it, such as the one in the [quick start](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/getting-started.md#2-add-the-plugin-and-say-who-the-shop-admin-is), to keep customers from setting it.
