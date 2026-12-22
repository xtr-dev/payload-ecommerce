# Limits and what is not included

Behaviour to plan for:

- **A second checkout of the same cart is rejected**, with `checkout_in_progress` or `already_ordered`. A checkout that stopped halfway, for example because the process died, holds its cart for 15 minutes.
- **Unpaid orders keep their stock** until you cancel them. See [Connecting payments](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/payments.md).
- **Carts and orders cannot have drafts.** The plugin claims a cart for checkout, and an order for the release of its stock, with a statement that Payload's drafts would undo. A config that turns `versions.drafts` on for the carts or the orders collection throws at startup with an error that names the collection. Versions without drafts work, and so do drafts on products, categories and coupons.
- **`addToCart` does not check stock.** A cart can hold more units than are in stock, and the order is then rejected. Each line of the returned cart says so in its `availability`, and its `maxQuantity` is the most that can be ordered.
- **Cart prices are not frozen.** The order is priced from the products at the moment it is created, which can differ from the subtotal the customer last saw.
- **Changing the lines or the coupon of an existing order does not adjust stock, coupon use or discount.** The admin panel allows it. Cancel the order and create a new one instead, with `createOrderFromCart` or a direct `payload.create` (see [Order fields](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md#order-fields)).
- **`getUserOrders` returns the 10 newest orders** and has no paging arguments. The [helpers reference](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#order-helpers) shows the `payload.find` call for the next page.
- **Order numbers are not sequential.** A number is `ORD-`, the time in milliseconds and six random digits, and the field is unique. The plugin never gives a number that a stored order has, and `createOrderFromCart` writes its order again with a new number when another server took the same one at the same moment.

  A direct `payload.create` in that last case, which takes two servers drawing the same six digits in one millisecond, fails with a Payload `ValidationError` on `orderNumber` (on MongoDB with a replica set, with the transient write conflict), as does an `orderNumber` of your own that is in use. See [Order numbers](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md#order-numbers).
- **No helper merges a guest cart into a customer's cart at sign-in.** Read the guest cart and add its lines to the customer's cart yourself.

Not included:

- Payments and emails. Send emails from your payment webhook or from a queued job.
- Shipping rates. Pass the `shipping` amount you calculated.
- Custom endpoints for carts and checkout, and React hooks or components.
- A currency field, multiple currencies, tax-inclusive prices and tax rates.
- Partial cancellations, and stock given back for a partial refund. Releasing stock is for the whole order. Partial payments and partial refunds are recorded in the order's `amountPaid` and `amountRefunded`, see [The payment ledger](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md#the-payment-ledger).
- Low-stock alerts, backorders and stock reservations with a time limit.
- Localized product fields. Add `localized: true` with a collection extender.

## Compared with `@payloadcms/plugin-ecommerce`

Payload's own plugin differs in three ways, according to its documentation and its package at version 3.96.0:

- It includes payment adapters (Stripe), a React provider with hooks, and multiple currencies. This plugin has none of those and no React dependency.
- It creates the order and reduces stock when a payment is confirmed, and its documentation mentions no coupons and says it does not handle taxes. This plugin creates the order before the payment, takes stock at that moment, and has coupons and a `calculateTax` option.
- It requires the exact Payload version it is released with (`"payload": "3.96.0"`). This plugin accepts Payload `^3.37.0`.
