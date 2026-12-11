# Helpers, hooks and exports

Reference for `getEcommerce(payload)`, the order hooks and the other exports of `@xtr-dev/payload-ecommerce`. Setup and tasks are in the [README](https://github.com/xtr-dev/payload-ecommerce#readme).

`getEcommerce(payload, options?)` returns four namespaces: `cart`, `orders`, `coupons` and `products`. It is a plain function for server code (server actions, route handlers, hooks, scripts). A call is cheap: it reads the configured slugs and builds the functions, so call it wherever you need it.

Ids are strings on MongoDB and numbers on Postgres and SQLite. Every helper accepts both and converts an id to the type its collection uses, so `'5'` from a URL works on SQL databases. In the tables, `Id` means `string | number`, and `{ req }?` is an optional last argument with a request whose transaction the call joins.

Errors are plain `Error` objects with the quoted message unless the table names another class. `NotFound` is Payload's error (HTTP status 404).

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
| `addToCart` | `{ productId: Id, quantity: number, variant?: string, userId?: Id, sessionId?: string }` | The cart. Creates one when the owner has none or it has expired. Adds to the quantity of an existing line for the same product and variant | `Either userId or sessionId is required`; a Payload `ValidationError` for a quantity below 1; `OrderRejectedError` for a variant the product does not have or a product that is not `active` (see [Lines that are refused](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/order-rejections.md#lines-that-are-refused)) |
| `getCart` | `(userId?: Id, sessionId?: string)` | The owner's most recently changed cart that has not expired, or `null`. For a guest: `getCart(undefined, sessionId)` | `Either userId or sessionId is required` |
| `updateCartItem` | `{ cartId: Id, productId: Id, quantity: number, variant?: string, owner?: CartOwner }` | The cart. Sets the quantity of that line; 0 or less removes it | `Cart not found` (missing, expired, or not the `owner`'s), `Item not found in cart` |
| `removeFromCart` | `{ cartId: Id, productId: Id, variant?: string, owner?: CartOwner }` | The cart. Does nothing when the cart has no such line | `Cart not found` |
| `clearCart` | `(cartId: Id, owner?: CartOwner)` | The cart, with no lines | `Cart not found` |
| `deleteExpiredCarts` | `({ now?: Date, req? })` | `{ deleted: number }`. The same function as the exported `deleteExpiredCarts(payload, options?)`, bound to this `payload` | An error listing the carts that could not be deleted |

`variant` says which line is meant. Leaving it out means the line without a variant, never "any line of this product". The exported `isSameCartLine(item, productId, variant)` is the comparison the helpers use.

`addToCart` does not check stock. That happens when the order is created.

### Cart expiry and cleanup

A cart expires 30 days after it was last changed. Every change moves `expiresAt` to 30 days from now, unless the change sets `expiresAt` itself.

`owner` is `{ userId?: Id, sessionId?: string }` (exported as `CartOwner`). When it is passed, the cart must belong to that `userId`, or to that `sessionId` when no `userId` is given, and a cart of anyone else is answered like a missing one. An `owner` with neither value matches no cart. Without `owner` the helpers act on whatever cart id they get. `createOrderFromCart` takes the same `owner` next to `cartId` and throws `Cart is empty or not found` on a mismatch.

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
| `createOrderFromCart` | `{ cartId: Id, orderData, owner?: CartOwner }`, see below | The new order, including `accessToken`. Empties the cart | `Shipping address is required: pass it as orderData.shippingAddress`, `Cart has expired`, `Cart is empty or not found`, `OrderRejectedError` for stock, coupon, a refused line or an `orderData.subtotal` that does not match the lines (see [When an order is rejected](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/order-rejections.md)), a tax error (see [Tax calculation](#tax-calculation)), Payload validation errors for missing address fields |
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
| `shipping` | `number` | 0 | Stored as given. Must never come from the client, see [Security](https://github.com/xtr-dev/payload-ecommerce#security) |
| `tax` | `number` | 0 | Stored as given. Must never come from the client. Replaced by the `calculateTax` hook when one is configured |
| `discount` | `number` | 0 | Must never come from the client. Lowered to the subtotal when it is larger. Ignored when the order has a coupon |
| `subtotal` | `number` | sum of the line totals | Leave it out. A value that differs from the sum of the line totals, after rounding both with `roundMoney`, rejects the order with `subtotal_mismatch`. The computed subtotal is what is stored |
| `status`, `paymentStatus` | `string` | `'pending'` | Stored as given. Must never come from the client |

Every order these helpers return is an `OrderResult`, which is safe to send to the order's customer:

- `user` and `coupon` are ids, never documents.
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

`createOrderFromCart` writes twice: it creates the order, then empties the cart. It has no protection of its own against a second call for the same cart.

- **Two calls for one cart at the same moment** both read the full cart, and each creates an order and takes stock. A call that starts after the cart was emptied throws `Cart is empty or not found`. The `checkout-locks` key in the README's [checkout route](https://github.com/xtr-dev/payload-ecommerce#checkout) stops the simultaneous case: of three requests sent together, one gets the order and two get status 409.
- **When emptying the cart fails**, `createOrderFromCart` throws the error of that update. The order exists and holds its stock, the caller never receives it, and the cart is still full. A retry without a guard creates a second order. In the checkout route that error is not a validation error, so the lock stays and a retry gets 409 until the cart changes. Look for the order in the admin panel. When it exists, empty the cart with `clearCart`. When no order was created, delete the lock so that the customer can try again.
- **On a database with transactions** (Postgres, or MongoDB with a replica set) you can pass a `req` that holds a transaction, as in `getEcommerce(payload, { req })`. Both writes join it, and rolling the transaction back on an error leaves no order. This covers the failed cart update. Keep the lock against simultaneous calls. SQLite without `transactionOptions` and MongoDB without a replica set have no transactions.

Locks are never deleted after a successful order. Delete old ones from a scheduled job.

## Order access tokens

Every order gets an `accessToken` when it is created: 32 random bytes written as 43 URL-safe characters. The README shows the [order link](https://github.com/xtr-dev/payload-ecommerce#guest-checkout-and-order-links) it is meant for.

- `getOrderByToken` returns the order only when the token is that order's token, and `null` otherwise. A wrong token, an order that does not exist and input that is not a string all give the same `null`, so order numbers cannot be probed. The token is compared in constant time.
- It reads with full access, also for helpers created with `overrideAccess: false`, because holding the token is the permission.
- Whoever has the link can see the order. A token in a URL ends up in server logs and browser history, and in the `Referer` header of requests the page makes unless the page sets a `Referrer-Policy`. The plugin does not expire or rotate tokens.
- The plugin generates the token on create and never changes it. The field cannot be read, written or filtered on through REST, GraphQL, the admin panel or the Local API with `overrideAccess: false`, also not by shop admins. `createOrderFromCart` returns it in every mode, and the other order helpers return it unless they were created with `overrideAccess: false`.
- Orders created before 0.3.0 have no token and are never returned by `getOrderByToken`. See [UPGRADING.md](https://github.com/xtr-dev/payload-ecommerce/blob/main/UPGRADING.md).

## Coupon helpers

| Helper | Arguments | Returns | Throws |
| --- | --- | --- | --- |
| `validateCoupon` | `{ code: string, cartTotal: number, userId?: Id, productIds?: Id[], categoryIds?: Id[] }` | An `ApplyCouponResult`, see [Previewing a coupon](#previewing-a-coupon). Does not use the coupon | Nothing for a refused coupon |
| `applyCoupon` | `(code, cartTotal, userId?, productIds?, categoryIds?)` | The same as `validateCoupon`, with positional arguments. Despite its name it applies nothing and counts no use. Use `validateCoupon` in new code | |
| `findCouponByCode` | `(code: string)` | The coupon or `null` | |
| `incrementCouponUsage` | `(id: Id, { req }?)` | The coupon. Counts one use. Orders do this themselves; call it only for uses that are not orders | `Coupon not found or its usage limit is reached` |
| `decrementCouponUsage` | `(id: Id, { req }?)` | The coupon. Releases one use, never below 0 | `NotFound` when the coupon does not exist |

`cartTotal` is the subtotal before discount, tax and shipping: the same amount an order calls `subtotal`.

### Previewing a coupon

`validateCoupon` runs the same checks without using the coupon:

```typescript
const result = await ecommerce.coupons.validateCoupon({
  code: 'save10', // matched ignoring case
  cartTotal: 100, // subtotal before discount, tax and shipping
  userId, // the signed-in customer; a coupon with a customerLimit is refused without it
  productIds, // needed for product-restricted coupons
  categoryIds, // needed for category-restricted coupons
})
// { valid: true, discount: 10, freeShipping: false, coupon }
// { valid: true, discount: 0, freeShipping: true, coupon }   for a free shipping coupon
// { valid: false, discount: 0, freeShipping: false, reason: 'expired', error: 'Coupon has expired', coupon }
```

A refusal has a `reason` to word your own message from. `error` is an English description meant for logs. The first check that fails is reported.

| `reason` | The coupon is refused because |
| --- | --- |
| `not_found` | no coupon has this code (the only refusal without `coupon`) |
| `inactive` | its status is `inactive` |
| `not_yet_valid` | `validFrom` is in the future |
| `expired` | `validUntil` has passed, or its status is `expired` |
| `usage_limit` | `usageCount` has reached `usageLimit` |
| `customer_required` | it has a `customerLimit` and no `userId` was given, so the limit cannot be counted. Ask the visitor to sign in |
| `customer_limit` | the customer's orders with it have reached `customerLimit` |
| `min_purchase` | `cartTotal` is below `minPurchase`. The result also has `minPurchase`, the stored amount, to format as your shop formats money |
| `not_applicable` | it has `appliesToProducts` and none of `productIds` is one of them, or it has `appliesToCategories` and none of `categoryIds` is one of them. A coupon with both has to match both |

The result type is exported as `ApplyCouponResult`, and the reasons as `CouponRefusalReason`. `coupon` is the whole coupon document, also on a refusal. Send a browser only the fields you picked, such as `valid`, `discount`, `freeShipping` and `reason`.

## Product helpers

| Helper | Arguments | Returns | Throws |
| --- | --- | --- | --- |
| `getProduct` | `(id: Id)`. An id, not a slug | The product, depth 2. With the default full access this includes draft and archived products | `NotFound` |
| `getProducts` | `({ category?: Id, status?, minPrice?, maxPrice?, search?, limit = 10, page = 1 })` | A page of products (`docs`, `totalDocs`, ...). Only `active` ones unless `status` is given. With the default full access, `status: 'draft'` returns drafts, so do not pass a `status` from a query string | |
| `checkInventory` | `(productId: Id, quantity: number, variant?: string, { req }?)` | `{ available: boolean, quantity: number }`. `quantity` is the units in stock, `Infinity` for a product without stock tracking | `Product not found: <id>` |
| `reduceInventory` | `(productId, quantity, variant?, { req }?)` | The product. Takes units out of stock in one atomic step | `Not enough stock for "<title>": <n> requested, <m> available`, `Product not found: <id>` |
| `restoreInventory` | `(productId, quantity, variant?, { req }?)` | The product. Puts units back | `Product not found: <id>` |

To find a product by slug, use `payload.find({ collection: 'products', where: { slug: { equals: slug } } })`.

`getProducts({ search })` looks for the text in the title and the SKU, ignoring case. On SQLite and MongoDB the query also includes the description field as stored. On Postgres it does not, because Postgres stores rich text as `jsonb` and cannot match it against text.

The inventory helpers are for stock movements that are not orders. Orders move stock themselves.

## Typed results

With [generated types](https://payloadcms.com/docs/typescript/generating-types) and the default collection slugs, the helpers return your generated document types:

```typescript
const cart = await ecommerce.cart.getCart(user.id) // Cart | null
const order = await ecommerce.orders.createOrderFromCart({ cartId, orderData }) // Order
const { docs } = await ecommerce.products.getProducts() // Product[]
```

The types are those of your collections named `carts`, `coupons`, `orders` and `products`. For a renamed collection, name its type yourself. Collections you leave out keep the default:

```typescript
import type { ShopCart, ShopOrder } from './payload-types'

const ecommerce = getEcommerce<{ carts: ShopCart; orders: ShopOrder }>(payload)
```

Do the same when your config has an unrelated collection with one of those four slugs. Without generated types, and for a renamed collection without a type argument, documents are untyped (`JsonObject & TypeWithID`).

The helper types are exported as `EcommerceHelpers`, `CartHelpers`, `OrderHelpers`, `CouponHelpers` and `ProductHelpers`, and each takes the document type as a type argument. `OrderAddress`, `ValidateCouponParams`, `GetOrderByTokenParams`, `CartOwner`, `OrderResult`, `OrderLineProduct` and `OrderLineImage` are exported too.

## Other exports

| Export | What it does |
| --- | --- |
| `getRelationshipId(value)` | The id of a relationship value, whether it is a bare id or a populated document |
| `isSameDocument(a, b)` | Whether two relationship values point at the same document |
| `toDocumentId(payload, collectionSlug, id)` | Converts an id to the type the collection stores, for your own Local API calls |
| `resolveUnitPrice(product, variant?)` | The unit price of a cart or order line. See [Prices, tax and totals](https://github.com/xtr-dev/payload-ecommerce#prices-tax-and-totals) |
| `calculateOrderTotal(parts, roundMoney?)` | The function behind `orders.calculateTotal`. Without the second argument it only removes floating point noise |
| `getRoundMoney(payload)`, `roundToTwoDecimals` | The configured rounding function, and the default |
| `deleteExpiredCarts(payload, options?)`, `isCartExpired(cart)`, `CART_LIFETIME_DAYS` | See [Cart expiry and cleanup](#cart-expiry-and-cleanup) |
| `getOrderRejection(error)`, `OrderRejectedError` | See [When an order is rejected](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/order-rejections.md) |
| `useEcommerce` | Deprecated name of `getEcommerce` |

## Order hooks

Both hooks are collection hooks on orders, so they run for every order that is created: by `createOrderFromCart`, the Local API, REST and the admin panel. They receive one argument and no `req`.

- `beforeCreateOrder(data)` receives the data of the new order after the coupon and the tax were applied and before the total is computed, and returns the data to save. Amounts you change here count in the total.
- `afterCreateOrder(order)` receives the saved order after its stock was taken and its coupon use counted. When it throws, the order is not created and both are released. On a database with transactions it runs inside the order's transaction, before the commit.

Neither hook receives `req` or `payload`. Get the Payload instance the way the rest of your server code does, for example with `getPayload({ config })`. What you read and write through it is outside the order's transaction.

When `beforeCreateOrder` throws, the create fails with that error before anything is written. Do not send emails from `afterCreateOrder`: a mailer that throws there cancels the order, and on a database with transactions the email can go out for an order that is rolled back afterwards. Send them from your payment webhook or from a queued job.

## Tax calculation

Tax is an amount added on top of the subtotal. Without the `hooks.calculateTax` option the tax of an order is the `tax` passed by the caller, or 0. With the option, the plugin calls the function for every new order and stores what it returns, rounded with `roundMoney`:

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
