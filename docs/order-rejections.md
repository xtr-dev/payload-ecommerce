# Order rejections

What happens when `@xtr-dev/payload-ecommerce` refuses an order or a cart line, and the data on the `OrderRejectedError` it throws. [Checkout](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/checkout.md) shows how to catch one with `getOrderRejection`.

A rejected order fails with an `OrderRejectedError`, whether it was created with `createOrderFromCart`, the Local API, REST, GraphQL or the admin panel. It is a Payload `ValidationError` (HTTP status 400) whose `message` is the reason in English. `getOrderRejection(error)` returns the reason as data, or `undefined` for any other error, such as a missing address field or a database error:

| `type` | `reason` | Also on the object |
| --- | --- | --- |
| `stock` | `out_of_stock` | `product`, `variant?`, `requested`, `available?` |
| `line` | `unknown_variant`, `variant_required` (the product has variants and the line names none), `product_unavailable` (the product is not `active` or does not exist), `invalid_quantity` (see [Quantities](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/quantities.md)) | `product`, `variant?`, `quantity?`, `variantChoices?` |
| `coupon` | `not_found`, `inactive`, `not_yet_valid`, `expired`, `usage_limit`, `customer_required`, `customer_limit`, `min_purchase`, `not_applicable` | `minPurchase?` |
| `amount` | `subtotal_mismatch`: your server code passed an `orderData.subtotal` that differs from the cart's lines. Leave `subtotal` out | `expected`, `received` |
| `cart` | `checkout_in_progress` (another `createOrderFromCart` call holds the cart), `already_ordered` (an order was made from the cart and it has not changed since) | |

A cart rejects the following with the same error:

- a new line whose product does not have the variant named, has variants while the line names none, does not exist or is not `active`
- a new or changed line whose quantity is not valid
- a change to its lines while the cart is being checked out

`getOrderRejection` therefore reads the reason from a failed `addToCart` too.

A line that is already in a cart is not checked again until `createOrderFromCart`, which then rejects the order until the line is removed. A cart read shows such a line with the `availability` `unavailable` or `variant_required`. Each field is described under [Every field](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/order-rejections.md#every-field).

## Every field

| `type` | `reason` | Other fields |
| --- | --- | --- |
| `stock` | `out_of_stock` | `product`: id of the product that is short. `variant`: the variant's name, when the variant has its own stock number and that is what is short. `requested`: units the order asks for, added up over its lines for that stock. `available`: units in stock when the order was checked |
| `line` | `unknown_variant` | `product`: id of the line's product. `variant`: the name the line gave, which is not the name of one of that product's variants |
| `line` | `variant_required` | `product`: id of the line's product, which has variants while the line names none. `variantChoices`: the product's variants, each `{ name, price, available, maxQuantity }` as on a cart line's `variant`, without stock numbers or SKUs. Empty when the product is not `active`, which only a direct order create can meet. Not given with the option `allowLinesWithoutVariant: true` |
| `line` | `product_unavailable` | `product`: id of a product that is not `active` or does not exist. Only from carts and `createOrderFromCart` |
| `line` | `invalid_quantity` | `product`: id of the line's product. `variant`: the line's variant, when it has one. `quantity`: the quantity the line gave, when it is a finite number. It is absent for `NaN`, `Infinity` and a value that is not a number |
| `coupon` | a `CouponRefusalReason`, the same value [`validateCoupon`](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#previewing-a-coupon) gives | `minPurchase` when the reason is `min_purchase` |
| `amount` | `subtotal_mismatch` | `expected`: the subtotal of the cart's lines at the products' current prices. `received`: the `orderData.subtotal` that was passed. Only from `createOrderFromCart` |
| `cart` | `checkout_in_progress` | None. Another `createOrderFromCart` call holds the cart. From `createOrderFromCart`, and from a cart save that changes the lines of such a cart |
| `cart` | `already_ordered` | None. An order was made from the cart in the last 15 minutes and the cart has no new lines. Only from `createOrderFromCart` |

- `available` is absent when the order passed the stock check and then lost the last units to a simultaneous order. Read the product again if you want to show a number. A coupon whose last use was taken the same way is rejected with `usage_limit`.
- The same object is on the error as `error.rejection` and `error.data.rejection`. Payload sends `data` in REST and GraphQL error responses, so a client of those can pass `errors[0]` of the response body to `getOrderRejection`.
- Prefer `getOrderRejection` to `instanceof OrderRejectedError`, which fails when a bundler ends up with two copies of the plugin.
- The types are exported as `OrderRejection`, `StockOrderRejection`, `LineOrderRejection`, `CouponOrderRejection`, `AmountOrderRejection` and `CartOrderRejection`.

The cart helpers do not have structured errors. They throw plain `Error` objects with the messages listed under [Helpers](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md).

## Lines that are refused

The `variant` of a cart or order line has to be exactly the `name` of one of the product's variants: `large` or `Large ` is not `Large`. Price and stock are both looked up by that name, so a near miss would be sold at the product's price from the product's stock while the order still reads as the variant.

A product without variants accepts no variant name at all. A product that has variants needs one named: a line without a variant would be sold at the product's own price from the product's own stock, and is refused with `variant_required` unless the plugin runs with `allowLinesWithoutVariant: true`.

Carts also refuse a product whose `status` is not `active` and the id of a product that does not exist, so a customer cannot put a draft or archived product in a cart by its id.

| Where | Unknown variant name | No variant, product has variants | Product not `active` or not found | Quantity that is not valid |
| --- | --- | --- | --- | --- |
| Saving a cart (`addToCart`, `updateCartItem`, Local API, REST, GraphQL) | refused for a line that is new to the cart | refused for a line that is new or whose quantity changes | refused for a line that is new to the cart | refused for a line that is new or whose quantity changes |
| `createOrderFromCart` | refused | refused | refused | refused |
| Creating an order directly (Local API, REST, admin panel) | refused | refused | accepted, so that an admin can record such an order | refused |
| Updating an order | not checked | not checked | not checked | refused for a line that is new or whose quantity changes |

A line that is already stored in a cart is not checked again when the cart is saved. A cart therefore keeps working after one of its products is archived or has a variant renamed, and `createOrderFromCart` refuses the order until that line is removed.

The same goes for a stored quantity: a cart that holds 1.5 units from before the shop sold whole units only can still be saved, and is refused at checkout until that line is corrected or removed. A stored line without a variant, from before the plugin refused it, stays in the cart as well: it can be removed but not given another quantity, a cart read marks it `variant_required`, and checkout refuses it.

An existing order is not checked again, except for the quantity of a line that an update adds or changes. Which quantities are valid is under [Quantities](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/quantities.md). The refusal from a cart is the same `OrderRejectedError`, so `getOrderRejection` reads it from a failed `addToCart` too.
