# Stock

A line draws from one stock number, or from none:

| The line | `inventory.trackQuantity` on | `inventory.trackQuantity` off |
| --- | --- | --- |
| Names a variant that has an `inventory` number | The variant's number | The variant's number |
| Names a variant whose `inventory` is empty | The product's `inventory.quantity` | No stock: any quantity can be ordered |
| Names no variant | The product's `inventory.quantity` | No stock: any quantity can be ordered |

The last row is a product without variants. For a product that has variants it only exists with the option `allowLinesWithoutVariant: true`; without it the line is rejected before any stock is looked at.

<p align="center"><img src="https://raw.githubusercontent.com/xtr-dev/payload-ecommerce/main/.github/assets/screenshots/admin-product-variants-stock.png" width="820" alt="The Variants field of a product in the Payload admin panel: two variants, each with a name, SKU, optional price override and its own Inventory number."></p>

A variant's own number always counts. `trackQuantity` only decides whether the product's `inventory.quantity` is used, and a variant number of `0` means that variant is sold out. To sell a variant without a limit, leave its `inventory` empty on a product with `trackQuantity` off. `inventory.lowStockThreshold` is a field for your own use and changes nothing here.

There are no backorders: a line cannot be ordered beyond its stock number.

The cart helpers tell the customer how much can be ordered without telling the stock. Every line of the cart they return has a `maxQuantity`: the highest quantity the line can be set to and still be ordered now. Use it as the upper limit of a quantity selector, and to say "Only 3 left".

```typescript
payloadEcommerce({ maxQuantityCap: 10 }) // the default
```

- For a line that draws from a stock number, `maxQuantity` is that stock, less what the other lines of the same cart take from the same number. The line's own quantity is not subtracted.
- It is never more than `maxQuantityCap`. A product with 4,000 in stock and a product whose stock is not tracked both report 10. A `maxQuantity` below the cap is the stock that is left for the line.
- It is 0 for a line that cannot be ordered: sold out, no longer for sale, a variant the product no longer has, or no variant where the product has some.
- The cap is not a purchase limit. A line for 25 units is accepted when there are 25 in stock.
- `maxQuantityCap: false` leaves `maxQuantity` out of every cart. A cap of `0`, a negative number, `Infinity` or a fraction (without `allowFractionalQuantities`) throws when the config is built.

The line's `product` and `variant` carry a `maxQuantity` too, which does not count what is in the cart. The exact rules are in the [helpers reference](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#how-many-can-be-ordered). `getProducts` and `getProduct` return product documents, which hold the stock numbers themselves, so they have no `maxQuantity`.

When an order is created with any status except `cancelled` or `refunded`, the plugin checks the stock of every line, rejects an order that asks for more than is available, and takes the stock.

When the order's `status` changes to `cancelled` or `refunded`, its stock and coupon use are released, once, also when it is cancelled twice by a double submit. The read-only order fields `inventoryReduced` and `couponUsageCounted` record what an order still holds.
