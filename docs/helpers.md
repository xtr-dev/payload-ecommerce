# Helpers, hooks and exports

Reference for `getEcommerce(payload)`, the order hooks and the other exports of `@xtr-dev/payload-ecommerce`. Setup is in [Getting started](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/getting-started.md).

`getEcommerce(payload, options?)` returns four namespaces: `cart`, `orders`, `coupons` and `products`. It is a plain function for server code (server actions, route handlers, hooks, scripts). A call is cheap: it reads the configured slugs and builds the functions, so call it wherever you need it.

Ids are strings on MongoDB and numbers on Postgres and SQLite. Every helper accepts both and converts an id to the type its collection uses, so `'5'` from a URL works on SQL databases. In the tables, `Id` means `string | number`, and `{ req }?` is an optional last argument with a request whose transaction the call joins.

Errors are plain `Error` objects with the quoted message unless the table names another class. `NotFound` is Payload's error (HTTP status 404).

## Overview of the helpers

The second argument of `getEcommerce` is `{ overrideAccess?, user?, req? }`:

- By default (`overrideAccess: true`) the helpers bypass the collections' access rules. A guest checkout needs that, because no access rule can identify a guest.
- With `{ overrideAccess: false, user }` the helpers read carts, orders and products and change carts and order statuses as that user, under the [access rules](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/access-control.md). `{ overrideAccess: false, req }` uses the user of that request.
- A `req` also makes every call join that request's database transaction.

| Helper | What it does |
| --- | --- |
| `cart.addToCart({ productId, quantity, variant?, userId?, sessionId? })` | Adds a line to the customer's cart, or adds to the quantity of the line when the cart has it. Creates the cart when there is none. Returns the cart |
| `cart.getCart(userId?, sessionId?)` | The customer's cart, or `null`. The arguments are positional: `getCart(userId)` or `getCart(undefined, sessionId)` |
| `cart.updateCartItem({ cartId, productId, quantity, variant?, owner? })` | Sets the quantity of a line. 0 removes the line. Returns the cart |
| `cart.removeFromCart({ cartId, productId, variant?, owner? })` | Removes a line. Returns the cart |
| `cart.clearCart(cartId, owner?)` | Removes every line. Returns the cart |
| `orders.createOrderFromCart({ cartId, orderData, owner? })` | Creates an order from the cart's lines, takes the stock, counts the coupon use and empties the cart |
| `orders.getOrder(orderId)` | The order. Throws Payload's `NotFound` when there is none |
| `orders.getOrderByToken({ orderNumber, token })` | The order when `token` is its access token, otherwise `null`. Takes `orderId` in place of `orderNumber` |
| `orders.getUserOrders(userId)` | A page (`docs`) with the customer's 10 newest orders. It takes no paging arguments (see [Limits](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/limits.md)) |
| `orders.updateOrderStatus({ orderId, status, trackingNumber?, trackingUrl? })` | Sets the `status`, the same as a `payload.update`, and returns the order as the other order helpers do |
| `coupons.validateCoupon({ code, cartTotal, userId?, productIds?, categoryIds? })` | Checks a coupon code for a cart without using it. Returns whether it is valid, the discount and the reason for a refusal. See [Coupons](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/coupons.md) |
| `products.getProducts({ category?, search?, minPrice?, maxPrice?, limit?, page?, sort?, depth? })` | A page of `active` products. See [Showing products](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/products.md) |

Pass `userId` or `sessionId`, not both: with neither the cart helpers throw, and with both they look the cart up by `userId`. `owner` is `{ userId }` or `{ sessionId }`. With it, a helper throws for a cart that belongs to someone else, as it does for a cart that does not exist.

The cart helpers and `validateCoupon` return results made for the customer, built from fields picked by name:

- A cart is `{ id, items, subtotal }`. Each line is `{ id, product, variant?, quantity, unitPrice, total, availability, maxQuantity }`, with the product as `{ id, title, slug, price, image, categories, available, maxQuantity }` and the variant as `{ name, price, available, maxQuantity }`. `availability` is `available`, `insufficient_stock`, `out_of_stock`, `unavailable` or `variant_required`.
- `maxQuantity` is the most the customer can order now, never more than the [`maxQuantityCap` option](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/stock.md) (10 by default).
- Stock numbers above that cap, the cart's `sessionId` and `user`, and fields you added to the carts or products collection are not in the cart.
- A product that is no longer `active` is reduced to `{ id, title, available: false, maxQuantity: 0 }`, where `title` is the one the cart line stored while the product was for sale.
- `validateCoupon` returns `{ valid, code, type, value?, discount, freeShipping }`, or `{ valid: false, code, reason, error, discount, freeShipping, minPurchase? }`.
- To get the stored documents from a cart helper or from `validateCoupon`, pass `{ fullDocument: true }` as the last argument: `getCart(userId, undefined, { fullDocument: true })`. Only the boolean `true` counts. The exact shapes are under [What the cart helpers return](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#what-the-cart-helpers-return).

Every order helper returns the order with customer-facing fields only: `user` and `coupon` are ids, `couponCode` is the code of that coupon, and each line's `product` is `{ id, title, slug, sku, images }`. The order includes its `accessToken`. The other helpers (`cart.deleteExpiredCarts`, `orders.calculateTotal`, `coupons.findCouponByCode`, `products.getProduct`, and the helpers that check, take and give back stock or coupon uses outside an order), and all arguments, return values and errors, are in the [helpers reference](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md).

## Helpers that run as a user

By default the helpers call the Local API with `overrideAccess: true`. To have the helpers enforce the access rules for a signed-in user, pass the user or the request with `overrideAccess: false`:

```typescript
const ecommerce = getEcommerce(payload, { overrideAccess: false, user })
// or: getEcommerce(payload, { overrideAccess: false, req })

await ecommerce.cart.getCart(user.id)    // their cart
await ecommerce.orders.getOrder(orderId) // throws NotFound unless it is their order
```

In that mode cart, order and product reads, cart changes and `updateOrderStatus` run as that user. `createOrderFromCart` reads the cart as the user, so it only works on their own cart, and then creates the order with full access. Coupon validation, the inventory helpers and `getOrderByToken` always run with full access. A `req` passed without `overrideAccess: false` is only used to join its transaction.

## Cart helpers

| Helper | Arguments | Returns | Throws |
| --- | --- | --- | --- |
| `addToCart` | `{ productId: Id, quantity: number, variant?: string, userId?: Id, sessionId?: string }`, `{ fullDocument }?` | The cart. Creates one when the owner has none or it has expired. Adds to the quantity of an existing line for the same product and variant | `Either userId or sessionId is required`; a Payload `OrderRejectedError` for a quantity that is not a whole number of at least 1 (`invalid_quantity`), for a variant the product does not have, for no variant when the product has variants (`variant_required`), a product that does not exist or is not `active` (see [Lines that are refused](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/order-rejections.md#lines-that-are-refused)), or a cart that is being checked out |
| `getCart` | `(userId?: Id, sessionId?: string, { fullDocument }?)` | The owner's most recently changed cart that has not expired, or `null`. For a guest: `getCart(undefined, sessionId)` | `Either userId or sessionId is required` |
| `updateCartItem` | `{ cartId: Id, productId: Id, quantity: number, variant?: string, owner?: CartOwner }`, `{ fullDocument }?` | The cart. Sets the quantity of that line; 0 or less removes it | `Cart not found` (missing, expired, or not the `owner`'s), `Item not found in cart`, `OrderRejectedError` for a quantity above 0 that is not a whole number (`invalid_quantity`), for a `variant_required` line (it can only be removed) and for a cart that is being checked out |
| `removeFromCart` | `{ cartId: Id, productId: Id, variant?: string, owner?: CartOwner }`, `{ fullDocument }?` | The cart. Does nothing when the cart has no such line | `Cart not found`, `OrderRejectedError` for a cart that is being checked out, unless the line is its last |
| `clearCart` | `(cartId: Id, owner?: CartOwner, { fullDocument }?)` | The cart, with no lines | `Cart not found` |
| `deleteExpiredCarts` | `({ now?: Date, req? })` | `{ deleted: number }`. The same function as the exported `deleteExpiredCarts(payload, options?)`, bound to this `payload` | An error listing the carts that could not be deleted |

`variant` says which line is meant. Leaving it out means the line without a variant, never "any line of this product".

The exported `isSameCartLine(item, productId, variant)` is the comparison the helpers use. `item` is a line of a cart document or a line of the `CartView` described below, so `cart.items.find((line) => isSameCartLine(line, productId, 'Large'))` works on what the helpers return. `variant` is always the variant's name.

`addToCart` does not check stock. That happens when the order is created. The `availability` of each line in the returned cart tells you beforehand, and its `maxQuantity` tells how many can be ordered.

"The cart" in the table is a `CartView`, described next, or the cart document when the last argument is `{ fullDocument: true }`.

A quantity may arrive as text, as it does from a form: `'2'` is read as 2, and text that is not a number is rejected like a fraction. With the `allowFractionalQuantities` option the rule is a number above 0 with at most six decimals. See [Quantities](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/quantities.md).

### What the cart helpers return

By default a cart helper returns a `CartView`: what a storefront needs to show the cart. You can send it as it is to the customer the cart belongs to.

```typescript
interface CartView {
  id: Id
  items: CartViewLine[]
  subtotal: number // the sum of the lines' totals
}

interface CartViewLine {
  id?: string // the id of the line's row in the cart
  product: CartViewProduct
  variant?: CartViewVariant // absent on a line for the product itself
  quantity: number
  unitPrice: number // one unit at the current price, the variant's own price included
  total: number // unitPrice × quantity, rounded with roundMoney
  availability: 'available' | 'insufficient_stock' | 'out_of_stock' | 'unavailable' | 'variant_required'
  variantChoices?: CartViewVariant[] // only on a variant_required line: the variants to choose from
  maxQuantity?: number // the highest quantity this line can be ordered in now, at most maxQuantityCap
}

interface CartViewProduct {
  id: Id
  title?: string // for a product that is not for sale: the title the cart line stored
  slug?: string // absent when the product has none
  price?: number // the product's own price
  image?: OrderLineImage // the product's first picture, absent when it has none
  categories?: Id[] // ids, for validateCoupon's categoryIds
  available: boolean // for sale and the product's own stock is not sold out
  maxQuantity?: number // what an empty cart could order from the product's own stock
}

interface CartViewVariant {
  name: string
  price?: number // one unit in this variant: its own price, or the product's
  available: boolean // the product is for sale, has this variant, and the variant is not sold out
  maxQuantity?: number // what an empty cart could order of this variant
}
```

`availability` says whether the line can be ordered as it stands:

| `availability` | Meaning |
| --- | --- |
| `available` | The product is for sale and there is stock for the line's quantity, or the line draws from no stock number. Other lines of the cart that draw from the same stock number take their share first |
| `insufficient_stock` | There is stock, but less than the line's quantity once the other lines that draw from the same stock number have their share |
| `out_of_stock` | There is no stock |
| `unavailable` | The product was deleted, is not `active`, cannot be read by the user the helpers run as, or no longer has the line's variant |
| `variant_required` | The product is for sale and has variants, and the line names none. Not given with the option `allowLinesWithoutVariant: true` |

Stock is read when the result is built and is not reserved, so a line that is `available` can still be rejected when the order is created.

An `unavailable` line has `unitPrice` 0 and `total` 0, and adds nothing to `subtotal`. When the product itself is not for sale, `product` is `{ id, title, available: false, maxQuantity: 0 }` and the variant `{ name, available: false, maxQuantity: 0 }`: a visitor can no longer read that product, so the cart shows nothing that is read from it.

The `title` is the cart line's own: the carts collection stores the product's title on each line (`items[].title`) whenever the cart is saved while the product is `active`, and keeps it afterwards, so you can tell the customer which item to remove. A product that was renamed after it was archived still shows the name the customer saw. `title` is absent when the line stored none, which is the case for a line last saved before the field existed.

A write of the cart cannot set it: the collection replaces whatever is sent. Keep the `product.id` and the variant's `name` to remove the line with `removeFromCart`.

A `variant_required` line was stored before the plugin refused such lines (until 0.6.1), or while the plugin was `disabled`. It also has `unitPrice` 0, `total` 0 and `maxQuantity` 0, and adds nothing to `subtotal`.

Its `product` is shown in full, and `variantChoices` lists the product's variants in the shape of a line's `variant`: `{ name, price, available, maxQuantity }`.

The cart keeps the line until you remove it. To replace it:

1. Ask the customer for a variant.
2. Add that variant with `addToCart`.
3. Remove the old line with `removeFromCart({ cartId, productId })`.

`updateCartItem` refuses to give it another quantity, and `createOrderFromCart` refuses the cart while it holds one.

`product.available` and `product.maxQuantity` are about the product's own stock only, also on a product that needs a variant.

#### How many can be ordered

`maxQuantity` is the number for the upper limit of a quantity selector and for a message such as "Only 3 left". The plugin option `maxQuantityCap` (default `10`) is the highest value it takes.

| The line | `maxQuantity` |
| --- | --- |
| Draws from a stock number (see [Stock](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/stock.md)) | That stock, less the quantities of the other lines of this cart that draw from the same number, and at most the cap |
| Draws from no stock number | The cap |
| Is `out_of_stock` or `unavailable`, or the other lines take all there is | `0` |

- The line's own quantity is not subtracted, so the number stays the same while the customer changes that line. A line with `quantity` 4 and `maxQuantity` 3 is `insufficient_stock`.
- A line without a variant and a line in a variant that has no stock number of its own both draw from the product's `inventory.quantity`. With 5 in stock, 2 in the first line and 1 in the second, the first reports 4 and the second 3. A variant with its own number shares it with no other line.
- Lines that are `unavailable` take nothing from the others. They have to be removed before the cart can be ordered.
- Setting a line to its `maxQuantity`, with the other lines as they are, gives a cart whose order is not refused for stock. One unit more is refused. Stock is not reserved, so this holds until another order takes the units.
- A `maxQuantity` equal to the cap says that at least that many can be ordered, not that the cap is all there is: with 25 in stock, a line for 25 is accepted. `availability` is what tells whether the line's own quantity can be ordered.
- It is a quantity the shop sells in: a whole number, or with `allowFractionalQuantities` a number with at most six decimals. A stock that is not such a quantity is rounded down.
- `product.maxQuantity` and `variant.maxQuantity` are the same number without the rest of the cart: what an empty cart could order of the product without a variant, and of the line's variant.

A product with more stock than the cap and a product whose stock is not tracked report the same number, so the cart tells a customer the stock only when it is below the cap.

Like `availability`, `maxQuantity` answers a question about the quantities in the customer's own cart, so a customer who fills a cart to find the point where a line turns `insufficient_stock` can still work out a higher stock. Neither field is meant to keep a stock number secret from someone who tries.

With `maxQuantityCap: false` the cart has no `maxQuantity` on its lines, products or variants.

`subtotal` is priced from the products when the result is built. The `subtotal` field of the cart document is the one computed at the cart's last save, which differs when a price changed since.

The result is built by copying these fields by name. The following are never in it:

- the cart's `sessionId`, `user`, `expiresAt` and `checkoutClaimedAt`. The session id is the only key to a guest cart and belongs in an `httpOnly` cookie, and the caller already knows whose cart it asked for
- stock numbers, except that a `maxQuantity` below the plugin's `maxQuantityCap` is the stock left for that line
- `sku`, `barcode`, `compareAtPrice`, `description`, `status`, the product's other variants (except as the `variantChoices` of a `variant_required` line) and its other pictures
- any field you added to the carts or products collection with a collection extender. To show one, read it yourself, or use `fullDocument`

`{ fullDocument: true }` as the last argument returns the cart document instead, as the Local API returns it at its default depth: with `sessionId`, the whole `user` document and whole product documents.

```typescript
const cart = await ecommerce.cart.getCart(user.id) // CartView | null
const document = await ecommerce.cart.getCart(user.id, undefined, { fullDocument: true }) // Cart | null
await ecommerce.cart.clearCart(cartId, owner, { fullDocument: true })
```

Only the boolean `true` switches it on. The text `'true'` from a query string or a form does not, and neither does a `fullDocument` among the first argument's fields, so a request cannot ask for the documents when its values are passed on as they came in. A cart document is not for a browser. Pick the fields you send from it.

### Cart expiry and cleanup

A cart expires 30 days after it was last changed. Every change moves `expiresAt` to 30 days from now, unless the change sets `expiresAt` itself.

`owner` is `{ userId?: Id, sessionId?: string }` (exported as `CartOwner`). When it is passed, the cart must belong to that `userId`, or to that `sessionId` when no `userId` is given, and a cart of anyone else is answered like a missing one.

An `owner` with neither value matches no cart. Without `owner` the helpers act on whatever cart id they get. `createOrderFromCart` takes the same `owner` next to `cartId` and throws `Cart is empty or not found` on a mismatch.

The helpers treat an expired cart as absent: `getCart` returns `null`, `addToCart` starts a new cart, `updateCartItem`, `removeFromCart` and `clearCart` throw `Cart not found`, and `createOrderFromCart` throws `Cart has expired`.

Expired carts stay in the database until you delete them. Nothing does that on its own. Pick one of three ways:

```typescript
// 1. From your own cron job, script or endpoint
import { deleteExpiredCarts } from '@xtr-dev/payload-ecommerce'

const { deleted } = await deleteExpiredCarts(payload)
```

```typescript
// 2. As a Payload jobs task that you queue yourself
payloadEcommerce({ cartCleanupTask: true })

await payload.jobs.queue({ task: 'ecommerce-delete-expired-carts', input: {} })
```

```typescript
// 3. As a task that Payload queues on a schedule. Needs Payload 3.49.0 or later.
payloadEcommerce({
  cartCleanupTask: { schedule: [{ cron: '0 3 * * *', queue: 'nightly' }] },
})
```

The task needs no existing `jobs` config, because the plugin adds it to `jobs.tasks`. A queued job runs when something processes its queue: `jobs.autoRun`, `payload jobs:run` or `payload.jobs.run()`.

With a `schedule`, Payload queues the task at those times, provided something handles schedules for that queue: `jobs.autoRun`, or `payload.jobs.handleSchedules()` from your own cron. Task schedules were added in Payload 3.49.0. On an older version the `schedule` is ignored without an error, and the task is only registered.

## Order helpers

| Helper | Arguments | Returns | Throws |
| --- | --- | --- | --- |
| `createOrderFromCart` | `{ cartId: Id, orderData, owner?: CartOwner }`, see below | The new order, including `accessToken`. Empties the cart | `Shipping address is required: pass it as orderData.shippingAddress`, `Cart has expired`, `Cart is empty or not found`, `OrderRejectedError` for stock, coupon, a refused line, an `orderData.subtotal` that does not match the lines or another checkout of the same cart (see [When an order is rejected](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/order-rejections.md)), a tax error (see [Tax calculation](#tax-calculation)), Payload validation errors for missing address fields. An order number that another order got first is not an error, and neither is MongoDB's [write conflict](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md#mongodb-write-conflicts) outside a transaction of your own: the order is written again, with a new number (see [Order numbers](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md#order-numbers)) |
| `getOrder` | `(orderId: Id)` | The order | `NotFound` |
| `getOrderByToken` | `{ orderId?: unknown, orderNumber?: unknown, token: unknown }`, exactly one of the first two | The order, or `null` | Nothing |
| `getUserOrders` | `(userId: Id)` | The first page of that user's orders, newest first: at most 10 orders, with `totalDocs` and `hasNextPage`. It takes no paging arguments; see below | |
| `updateOrderStatus` | `{ orderId: Id, status, trackingNumber?: string, trackingUrl?: string }` | The updated order. `status` is one of the six order statuses | `NotFound` |
| `calculateTotal` | `({ subtotal?, discount?, tax?, shipping? })` | A number: the total an order with these amounts gets, rounded with `roundMoney`. Synchronous | Nothing |

`orderData` for `createOrderFromCart`:

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `shippingAddress` | `OrderAddress` | required | |
| `billingAddress` | `OrderAddress` | the shipping address | |
| `customerEmail` | `string` | none | |
| `paymentMethod`, `notes` | `string` | none | |
| `couponCode` | `string` | none | Looked up ignoring case. An unknown code rejects the order with `not_found` |
| `coupon` | `Id` | none | The coupon's id, as an alternative to `couponCode`. When both are passed, `coupon` is used and the code is not looked up |
| `shipping` | `number` | 0 | Stored as given. Must never come from the client, see [Security](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/security.md) |
| `tax` | `number` | 0 | Stored as given. Must never come from the client. Replaced by the `calculateTax` hook when one is configured |
| `discount` | `number` | 0 | Must never come from the client. Lowered to the subtotal when it is larger. Ignored when the order has a coupon |
| `subtotal` | `number` | sum of the line totals | Leave it out. A value that differs from the sum of the line totals, after rounding both with `roundMoney`, rejects the order with `subtotal_mismatch`. The computed subtotal is what is stored |
| `status`, `paymentStatus` | `string` | `'pending'` | Stored as given. Must never come from the client |

Every order these helpers return is an `OrderResult`, which is safe to send to the order's customer:

- `user` and `coupon` are ids, never documents.
- `couponCode` is the code of the order's coupon, to show on an order page without reading the coupons collection, which customers cannot read. It is the code the coupon has now. It is absent when the order has no coupon or the coupon was deleted. Nothing else of the coupon is returned. If your orders collection has a `couponCode` field of its own, the value stored there is returned.
- Each line's `product` is `{ id, title, slug, sku, images }` (`OrderLineProduct`). Each image is `{ id, url, thumbnailURL, filename, mimeType, width, height, alt, sizes }` (`OrderLineImage`), without the fields that are empty. A product that no longer exists has only its `id`. The product's price, variants, stock and other fields are left out; the price that counts is the line's own `price`.
- Every other field of the order is returned as stored. That includes `accessToken` unless the helpers were created with `overrideAccess: false`.
- The products are read with full access, also for helpers that act as a user, so a customer's old order still shows the title of a product that is archived by now.

Server code that needs the user, the coupon or the full products reads the order itself:

```typescript
const order = await payload.findByID({ collection: 'orders', id: orderId, depth: 2 })
```

To read a user's orders beyond the first 10, call the Local API with the same query and your own paging:

```typescript
const page2 = await payload.find({
  collection: 'orders',
  where: { user: { equals: userId } },
  sort: '-createdAt',
  depth: 0,
  limit: 10,
  page: 2,
})
```

### Double submits and a failed cart update

`createOrderFromCart` claims the cart before it reads the lines. The claim is one conditional database statement on the cart's `checkoutClaimedAt` field ("set it, but only if it is empty"), which the database grants to one caller. The call that got the claim reads the lines, creates the order, empties the cart and leaves the moment of the order in the field.

- **A second call for the same cart creates no order.** It is rejected with an `OrderRejectedError` whose rejection is `{ type: 'cart', reason: 'checkout_in_progress' }` while the first call is running, and `{ type: 'cart', reason: 'already_ordered' }` once the first call has made the order. Of three requests sent together, one gets the order. The `already_ordered` answer is given for 15 minutes after the order. After that, the emptied cart is an empty cart again (`Cart is empty or not found`).
- **A call that makes no order gives the cart back.** A rejection for stock, a coupon, a line or the subtotal, a validation error and a throwing `beforeCreateOrder`, `calculateTax` or `afterCreateOrder` hook all release the claim, and the same call can be repeated at once.
- **The cart can be ordered again as soon as it has new lines.** Saving lines to a cart that was ordered clears the field.
- **While a checkout is in progress the cart's lines cannot be changed.** `addToCart`, `updateCartItem`, `removeFromCart` and a save through the Local API, REST or GraphQL are rejected with `checkout_in_progress`, so the order holds exactly the lines the cart had when it was claimed. A change saved before the claim is part of the order: the lines are read after the claim. Emptying the cart is the one change that is accepted. It has no effect on the order.
- **A claim holds for 15 minutes** (the exported `CHECKOUT_CLAIM_MINUTES`). A process that dies between the claim and the order leaves the claim behind, and on a database without transactions nothing undoes it.

  For those 15 minutes the cart is rejected with `checkout_in_progress` and its lines cannot be changed. After that the next `createOrderFromCart` takes the claim over, and a change to the lines clears it. A checkout that takes longer than 15 minutes, hooks included, can therefore be overtaken by a second one.
- **When emptying the cart fails, the order is returned anyway.** By then the order exists and holds its stock, so an error would make your code report a failed checkout. The failure is logged with `payload.logger.error` in a message that starts with `[payload-ecommerce] Order <id> was created, but its cart <id> could not be emptied`. The cart keeps its lines and its claim, so repeated requests are rejected with `checkout_in_progress` for 15 minutes.

  Empty the cart with `clearCart`, which is accepted during that time. Without that, the cart can be ordered again once the claim has lapsed.
- **With a `req` that holds a transaction**, as in `getEcommerce(payload, { req })`, the claim, the order and the emptied cart are all part of that transaction. Rolling it back leaves the cart full and unclaimed. Payload rolls the transaction of a request back when an operation on it fails, so in this case a failed cart update is thrown: the order is gone with the transaction.

  Two things differ for simultaneous calls that each bring a transaction. On Postgres the second call waits until the first transaction ends and is then rejected with `already_ordered`. On MongoDB the second call fails with a [write conflict](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md#mongodb-write-conflicts) and is rejected with `already_ordered` when it is run again.

The claim does not stop a cart save that had already read the cart when the claim was made, because Payload reads a document and writes it back in two steps. Such a save keeps the claim in place. Lines it writes after the order was priced are not in the order, and are either emptied with the rest or left in the cart, depending on which write lands last.

On a database adapter other than Payload's Postgres, SQLite and MongoDB adapters, or when the field has a custom `dbName`, the claim falls back to a read followed by a write and two simultaneous calls can both create an order. The plugin logs a warning that starts with `[payload-ecommerce] No atomic cart claim` the first time.

Do not turn on drafts for the carts collection: the claim is not written to a cart's versions, and the plugin logs a warning at startup when it finds them.

## Order access tokens

Every order gets an `accessToken` when it is created: 32 random bytes written as 43 URL-safe characters. [Guest checkout and order links](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/checkout.md#guest-checkout-and-order-links) shows the order link it is meant for.

- `getOrderByToken` returns the order only when the token is that order's token, and `null` otherwise. A wrong token, an order that does not exist and input that is not a string all give the same `null`, so order numbers cannot be probed. The token is compared in constant time.
- It reads with full access, also for helpers created with `overrideAccess: false`, because holding the token is the permission.
- Whoever has the link can see the order. A token in a URL ends up in server logs and browser history, and in the `Referer` header of requests the page makes unless the page sets a `Referrer-Policy`. The plugin does not expire or rotate tokens.
- The plugin generates the token on create and never changes it. The field cannot be read, written or filtered on through REST, GraphQL, the admin panel or the Local API with `overrideAccess: false`, also not by shop admins. `createOrderFromCart` returns it in every mode, and the other order helpers return it unless they were created with `overrideAccess: false`.
- Orders created before 0.3.0 have no token and are never returned by `getOrderByToken`. See [UPGRADING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/UPGRADING.md).

## Coupon helpers

| Helper | Arguments | Returns | Throws |
| --- | --- | --- | --- |
| `validateCoupon` | `{ code: string, cartTotal: number, userId?: Id, productIds?: Id[], categoryIds?: Id[] }`, `{ fullDocument }?` | A `CouponPreview`, see [Previewing a coupon](#previewing-a-coupon). Does not use the coupon | Nothing for a refused coupon |
| `applyCoupon` | `(code, cartTotal, userId?, productIds?, categoryIds?, { fullDocument }?)` | The same as `validateCoupon`, with positional arguments. Despite its name it applies nothing and counts no use. Use `validateCoupon` in new code | |
| `findCouponByCode` | `(code: string)` | The coupon document or `null` | |
| `incrementCouponUsage` | `(id: Id, { req }?)` | The coupon document. Counts one use. Orders do this themselves; call it only for uses that are not orders | `Coupon not found or its usage limit is reached` |
| `decrementCouponUsage` | `(id: Id, { req }?)` | The coupon document. Releases one use, never below 0 | `NotFound` when the coupon does not exist |

`cartTotal` is the subtotal before discount, tax and shipping: the same amount an order calls `subtotal`.

`findCouponByCode`, `incrementCouponUsage` and `decrementCouponUsage` are bookkeeping for server code and always return the whole coupon document, with its usage count and limits. Do not send it to a browser.

### Previewing a coupon

`validateCoupon` runs the same checks without using the coupon:

```typescript
const result = await ecommerce.coupons.validateCoupon({
  code: 'save10', // matched ignoring case
  cartTotal: 10000, // subtotal before discount, tax and shipping, in cents
  userId, // the signed-in customer; a coupon with a customerLimit is refused without it
  productIds, // needed for product-restricted coupons
  categoryIds, // needed for category-restricted coupons
})
// { valid: true, code: 'SAVE10', type: 'percentage', value: 10, discount: 1000, freeShipping: false }
// { valid: true, code: 'SHIPFREE', type: 'freeShipping', discount: 0, freeShipping: true }
// { valid: false, code: 'SAVE10', reason: 'expired', error: 'Coupon has expired', discount: 0, freeShipping: false }
```

This is a `CouponPreview`, and you can send it as it is to whoever typed the code:

```typescript
type CouponPreview =
  | {
      valid: true
      code: string // as stored, in upper case
      type: 'percentage' | 'fixed' | 'freeShipping'
      value?: number // the percentage or the fixed amount; absent for freeShipping
      discount: number // what the coupon takes off this cart, rounded with roundMoney
      freeShipping: boolean
    }
  | {
      valid: false
      code: string // as stored, or as it was looked up when no coupon has it
      reason: CouponRefusalReason
      error: string
      discount: number // always 0
      freeShipping: boolean // always false
      minPurchase?: number // only with the reason min_purchase
    }
```

It is built by copying these fields by name. The coupon's id, `usageCount`, `usageLimit`, `customerLimit`, `maxDiscount`, `validFrom`, `validUntil`, `status`, `description`, product and category restrictions, and any field you added to the coupons collection are never in it. A `reason` does tell the visitor something about the coupon: that the code exists, or that its limit is reached.

To apply the coupon, pass the code to `createOrderFromCart` as `orderData.couponCode`. The order runs the same checks again.

`{ fullDocument: true }` as the second argument returns an `ApplyCouponResult` instead: `{ valid, discount, freeShipping, reason?, error?, minPurchase?, coupon }`, where `coupon` is the whole coupon document, also on a refusal (except `not_found`). Only the boolean `true` switches it on, as for the [cart helpers](#what-the-cart-helpers-return). That result is not for a browser.

A refusal has a `reason` to word your own message from. `error` is an English description meant for logs. The first check that fails is reported.

| `reason` | The coupon is refused because |
| --- | --- |
| `not_found` | no coupon has this code |
| `inactive` | its status is `inactive` |
| `not_yet_valid` | `validFrom` is in the future |
| `expired` | `validUntil` has passed, or its status is `expired` |
| `usage_limit` | `usageCount` has reached `usageLimit` |
| `customer_required` | it has a `customerLimit` and no `userId` was given, so the limit cannot be counted. Ask the visitor to sign in |
| `customer_limit` | the customer's orders with it have reached `customerLimit` |
| `min_purchase` | `cartTotal` is below `minPurchase`. The result also has `minPurchase`, the stored amount, to format as your shop formats money |
| `not_applicable` | it has `appliesToProducts` and none of `productIds` is one of them, or it has `appliesToCategories` and none of `categoryIds` is one of them. A coupon with both has to match both |

The result types are exported as `CouponPreview` and `ApplyCouponResult`, and the reasons as `CouponRefusalReason`.

## Product helpers

| Helper | Arguments | Returns | Throws |
| --- | --- | --- | --- |
| `getProduct` | `(id: Id, { allowAnyStatus? }?)`. An id, not a slug | The product, depth 2. Only an `active` product, unless `allowAnyStatus` is `true` | `NotFound` when no product has the id, and, without `allowAnyStatus: true`, when the product is a draft or archived. The two cannot be told apart |
| `getProducts` | `({ category?: Id, status?, allowAnyStatus?, minPrice?, maxPrice?, search?, limit = 10, page = 1, sort?, depth = 2 })` | A page of products (`docs`, `totalDocs`, ...). Only `active` ones. With `allowAnyStatus: true`, `status` selects `draft`, `active` or `archived`. `sort` is passed to Payload (`'price'`, `'-createdAt'`) and applies before paging. `depth` sets how deep relationships are populated | `getProducts: products with status "draft" are only returned with allowAnyStatus: true. ...` for a `status` other than `active` without `allowAnyStatus: true` |
| `checkInventory` | `(productId: Id, quantity: number, variant?: string, { req }?)` | `{ available: boolean, quantity: number }`. `quantity` is the units in stock: the variant's own number when it has one, else the product's `inventory.quantity`, and `Infinity` when the line draws from no stock number. The quantity asked for is compared as given, also when it is a fraction | `Product not found: <id>` |
| `checkLine` | `(productId: Id, variant?: string, { quantity?, req }?)` | The rejection `addToCart` would give a new line, or `null` when it would take the line. Reasons: `product_unavailable`, `variant_required` (with `variantChoices`), `unknown_variant`, and `invalid_quantity` when `quantity` is given. Writes nothing and does not check stock | Nothing for a missing product: that is `product_unavailable` |
| `reduceInventory` | `(productId, quantity, variant?, { req }?)` | The product. Takes units out of stock in one atomic step. Does nothing when the line draws from no stock number | `Not enough stock for "<title>": <n> requested, <m> available`, `Product not found: <id>`, `reduceInventory: quantity <n> is not valid, …` for a quantity a line could not have |
| `restoreInventory` | `(productId, quantity, variant?, { req }?)` | The product. Puts units back. Does nothing when the line draws from no stock number | `Product not found: <id>`, `restoreInventory: quantity <n> is not valid, …` |

`checkInventory` does not check the line itself. For a product with variants, a line without a variant or with an unknown one reads the product's own stock, which is often 0. Call `checkLine` first, and ask for the stock only when it returns `null`:

```ts
const { products } = getEcommerce(payload)
const rejection = await products.checkLine(productId, variant, { quantity })
if (rejection) {
  return rejection // for example, ask the customer to choose a variant
}
const stock = await products.checkInventory(productId, quantity, variant)
```

To find a product by slug, use `payload.find({ collection: 'products', where: { slug: { equals: slug } } })`.

`allowAnyStatus` has to be the boolean `true`. A value from a query string or a form is text, so `?status=draft&allowAnyStatus=true` passed on to `getProducts` as it came in is refused like `?status=draft` alone. This holds for helpers created with `overrideAccess: false` as well: a shop admin's helpers return drafts only with the option. Set it in server code that is meant to see products that are not for sale, and do not copy it from a request.

`getProducts({ search })` looks for the text in the title, the SKU and the description, ignoring case, anywhere in the value. It works the same on SQLite, Postgres and MongoDB. The description is searched through `descriptionText`, the [plain-text copy](collections.md#the-plain-text-copy-of-the-description) the products collection keeps of it, so the text has to occur in the description as one run: `oak table` does not find "table of solid oak".

The text is matched as written. `%` and `_`, which SQL patterns read as "any text" and "any character", find only products that contain those characters, so a search for `%` does not return every product.

On SQLite a search text with `%` or `_` costs a second query: Payload's SQLite adapter cannot switch the wildcards off, so the plugin reads the searched fields of the products that the wildcard query finds, without paging, and compares them with the text itself.

### Searching more product fields

A text field that you add to products is not searched until you name it in the plugin's `productSearchFields` option. This config adds a `summary` to products and makes `getProducts({ search: 'porridge' })` find a product whose summary is "A deep bowl for porridge":

```typescript
payloadEcommerce({
  collections: {
    products: (base) => ({ ...base, fields: [...base.fields, { name: 'summary', type: 'text' }] }),
  },
  productSearchFields: ['summary'],
})
```

The named fields are searched the way the title is: ignoring case, anywhere in the value, with `%` and `_` as ordinary characters.

- A name has to belong to a top-level `text` or `textarea` field with one value. A field inside a row, a collapsible or a tab without a name counts as top-level. A field inside a group, an array, a block or a named tab cannot be named, and neither can a `hasMany` field or a virtual field.
- A rich text field cannot be named, for the reason `description` is searched through [`descriptionText`](collections.md#the-plain-text-copy-of-the-description). Keep its text in a text field with a hook of your own and name that field.
- A value that is not a list of names throws when the config is built. A name that no field of the products collection has, or that belongs to a field of another type, throws when Payload starts, before your `onInit` runs. The message lists the fields that can be named. The check runs at startup because a plugin listed after this one can still add fields.
- A localized field is searched in the locale of the request.
- A search tells a visitor whether a field contains a text. The helpers bypass access control unless you create them with `overrideAccess: false`, so this also holds for a field whose `access.read` hides the value. Name only fields that every visitor may read.

### Filling `descriptionText` for existing products

A product that was last saved before `descriptionText` existed (0.6.1 and earlier) has no copy, and `getProducts({ search })` finds it by its title and SKU only. Its next save writes the copy.

To fill it for all products at once, run this once after the upgrade, from a script or a migration:

```typescript
import { backfillProductDescriptionText } from '@xtr-dev/payload-ecommerce'

const { checked, updated } = await backfillProductDescriptionText(payload)
```

It reads every product in batches of 100 (`{ batchSize }` changes that) and writes back the ones whose copy differs from the text of their description, so a second run writes nothing. The write is the stored product with the copy filled in, and goes straight to the database adapter:

- No collection or field hook runs, yours included, and no access rule is checked.
- `updatedAt` keeps its value when the database adapter stores the value it is given, as it does in Payload 3.94. Payload 3.37 stamps every write, and `updatedAt` then becomes the time of the backfill. Check one product after the run if you depend on it.
- No version is created. On a collection with versions, the stored versions stay as they are and the published product gets the copy.
- With a localized description, every locale is filled.

`{ req }` runs it in the transaction of that request, and `{ productsSlug }` names another collection than the one the plugin was configured with. A product that is saved while its batch is being processed can get the text of the description it had before that save, which its next save corrects.

The inventory helpers are for stock movements that are not orders. Orders move stock themselves.

`getProduct` and `getProducts` return product documents, with `inventory` and the variants' numbers in them, so they have no `maxQuantity`. Pick what you send to a browser, for example `Math.min(10, product.inventory.quantity)` for a product that has `inventory.trackQuantity`.

## Typed results

With [generated types](https://payloadcms.com/docs/typescript/generating-types) and the default collection slugs, the helpers return your generated document types:

```typescript
const cart = await ecommerce.cart.getCart(user.id) // CartView | null
const document = await ecommerce.cart.getCart(user.id, undefined, { fullDocument: true }) // Cart | null
const order = await ecommerce.orders.createOrderFromCart({ cartId, orderData }) // OrderResult<Order>
const { docs } = await ecommerce.products.getProducts() // Product[]
```

The types are those of your collections named `carts`, `coupons`, `orders` and `products`. For a renamed collection, name its type yourself. Collections you leave out keep the default:

```typescript
import type { ShopCart, ShopOrder } from './payload-types'

const ecommerce = getEcommerce<{ carts: ShopCart; orders: ShopOrder }>(payload)
```

Do the same when your config has an unrelated collection with one of those four slugs. Without generated types, and for a renamed collection without a type argument, documents are untyped (`JsonObject & TypeWithID`).

The helper types are exported as `EcommerceHelpers`, `CartHelpers`, `OrderHelpers`, `CouponHelpers` and `ProductHelpers`, and each takes the document type as a type argument. `OrderAddress`, `ValidateCouponParams`, `GetOrderByTokenParams`, `CartOwner`, `StoredCartLine`, `CartViewLineIdentity` (the two line shapes `isSameCartLine` takes), `OrderResult`, `OrderLineProduct` and `OrderLineImage` are exported too, as are the default results of the cart and coupon helpers (`CartView`, `CartViewLine`, `CartViewProduct`, `CartViewVariant`, `CartLineAvailability`, `CouponPreview`, `AcceptedCouponPreview`, `RefusedCouponPreview`, `CouponType`) and the option types `FullDocumentOptions` and `CustomerSafeOptions`.

The object arguments of the cart, order and product helpers have exported types too: `AddToCartParams`, `UpdateCartItemParams`, `RemoveFromCartParams`, `CreateOrderFromCartParams`, `UpdateOrderStatusParams` and `GetProductsParams`. `InventoryOptions` is the `{ req }` that `checkInventory`, `reduceInventory` and `restoreInventory` take last, and `ProductStatusOptions` is the last argument of `getProduct`. Import one to type a function of your own that builds the argument:

```typescript
import type { AddToCartParams } from '@xtr-dev/payload-ecommerce'

const cartLineFor = (sessionId: string, productId: number, quantity: number): AddToCartParams => ({
  productId,
  quantity,
  sessionId,
})

await getEcommerce(payload).cart.addToCart(cartLineFor(sessionId, 12, 1))
```

The return type of a cart helper and of `validateCoupon` follows the option: the document type with `{ fullDocument: true }`, the default result without it. The option has to be the literal `true` or `false` for that. A variable of type `boolean` does not compile, so branch on it and make two calls.

## Other exports

| Export | What it does |
| --- | --- |
| `getRelationshipId(value)` | The id of a relationship value, whether it is a bare id or a populated document |
| `isSameDocument(a, b)` | Whether two relationship values point at the same document |
| `toDocumentId(payload, collectionSlug, id)` | Converts an id to the type the collection stores, for your own Local API calls |
| `resolveUnitPrice(product, variant?)` | The unit price of a cart or order line. See [Prices, tax and totals](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/prices-and-tax.md) |
| `calculateOrderTotal(parts, roundMoney?)` | The function behind `orders.calculateTotal`. Without the second argument it only removes floating point noise |
| `DEFAULT_MAX_QUANTITY_CAP` | `10`, the `maxQuantityCap` a shop has when it does not set the option |
| `getRoundMoney(payload)` | The configured rounding function, `Math.round` by default |
| `roundToTwoDecimals` | Deprecated. Rounds to two decimals, which is not a valid `roundMoney`, because amounts are whole cents |
| `convertMoneyToCents(payload, options?)` | Converts a shop that stored major units to cents, once. See [UPGRADING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/UPGRADING.md) |
| `deleteExpiredCarts(payload, options?)`, `isCartExpired(cart)`, `CART_LIFETIME_DAYS` | See [Cart expiry and cleanup](#cart-expiry-and-cleanup) |
| `backfillProductDescriptionText(payload, options?)`, `PRODUCT_DESCRIPTION_TEXT_FIELD` | Fills the plain-text copy of the description for products saved before it existed, and the name of that field (`'descriptionText'`). See [Filling `descriptionText` for existing products](#filling-descriptiontext-for-existing-products) |
| `getOrderRejection(error)`, `OrderRejectedError` | See [When an order is rejected](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/order-rejections.md) |
| `useEcommerce` | Deprecated name of `getEcommerce` |

## Order hooks

Both hooks are collection hooks on orders, so they run for every order that is created: by `createOrderFromCart`, the Local API, REST and the admin panel. They receive one argument and no `req`.

- `beforeCreateOrder(data)` receives the data of the new order after the coupon and the tax were applied and before the total is computed, and returns the data to save. Amounts you change here count in the total.
- `afterCreateOrder(order)` receives the saved order after its stock was taken and its coupon use counted. When it throws, the order is not created and both are released. On a database with transactions it runs inside the order's transaction, before the commit.

Neither hook receives `req` or `payload`. Get the Payload instance the way the rest of your server code does, for example with `getPayload({ config })`. What you read and write through it is outside the order's transaction.

When `beforeCreateOrder` throws, the create fails with that error before anything is written. Do not send emails from `afterCreateOrder`: a mailer that throws there cancels the order, and on a database with transactions the email can go out for an order that is rolled back afterwards. Send them from your payment webhook or from a queued job.

## Tax calculation

Tax is an amount added on top of the subtotal. Without the `hooks.calculateTax` option the tax of an order is the `tax` passed by the caller, or 0. With the option, the plugin calls the function for every new order, and for an update that changes the order's items, subtotal, discount, shipping or an address, and stores what it returns, rounded to whole cents with `roundMoney`. Amounts are in cents, so the function receives and returns cents:

```typescript
const rates: Record<string, number> = { CA: 0.0725, NY: 0.08875, TX: 0.0625 }

payloadEcommerce({
  hooks: {
    calculateTax: ({ subtotal, discount, shippingAddress }) =>
      (subtotal - discount) * (rates[shippingAddress?.state ?? ''] ?? 0),
  },
})
```

The function receives `{ items, subtotal, discount, shipping, shippingAddress, billingAddress }`. `items` are the order lines (`product`, `variant`, `quantity`, `price`, `total`), and from `createOrderFromCart` a line's `product` is the id, not the document. `discount` is the coupon's discount when the order has a coupon.

- A negative result is stored as 0.
- On update, the function runs only when the lines, an amount or an address differ from the stored order, so a status update does not re-tax an order.
- When the function throws, or returns something that is not a finite number, the create or update fails with `Order was not created: tax could not be calculated (<the function's message>)` and nothing is written. The function's own error is on the thrown error's `cause`. To accept orders while your tax service is down, catch the error inside the function and return a fallback amount.

For prices that already include VAT, do not set the option, and work out the VAT portion for display yourself.
