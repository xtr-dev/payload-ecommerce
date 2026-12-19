# Quantities

The quantity of a cart or order line is a whole number of at least 1. Anything else is rejected with `{ type: 'line', reason: 'invalid_quantity' }`: a fraction, `NaN`, `Infinity`, and text that is not a whole number. This holds for `addToCart` and `updateCartItem`, for a cart or an order saved through the Local API, REST, GraphQL or the admin panel, and for `createOrderFromCart`. `updateCartItem` still removes the line for a quantity of 0 or less.

A shop that sells by weight or length turns fractions on for all of its products:

```typescript
payloadEcommerce({ allowFractionalQuantities: true })
```

- A quantity is then a number above 0 with at most six decimals, so `0.25` and `1.005` are accepted and `0` and `1/3` are not. Round a computed quantity before you pass it.
- A line's total is the unit price times the quantity, rounded to whole cents with `roundMoney`. Half a cent rounds up: 0.5 at 1999 is 1000, and 0.7 at 45 is 32. The exported `calculateLineTotal(price, quantity, roundMoney)` is the function the plugin uses.
- Stock numbers can be fractions too. The plugin rounds a stock number to six decimals whenever an order changes it, so three orders of 0.1 take a stock of 0.3 to exactly 0.
- A line's `maxQuantity` and the `maxQuantityCap` option can be fractions as well, with at most six decimals: a stock of 0.3 with 0.1 in another line of the cart reports 0.2.
- The option is for the whole shop. To sell some products per piece, check their quantities in your own route or in a hook on the carts collection.

A cart that already holds a quantity the shop no longer accepts, for example 1.5 from before the option was turned off, keeps working: other lines can be added and removed. `createOrderFromCart` rejects the order with `invalid_quantity` and the product of that line until the customer sets the line to a valid quantity with `updateCartItem` or removes it.

An order that was stored with such a quantity can still be updated, cancelled and refunded, and gives back the units it took.
