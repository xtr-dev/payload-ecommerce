# Checkout

This example has two Next.js route handlers for a guest storefront. The first adds a product to the cart and sets the session cookie:

```typescript
// app/api/cart/route.ts
import config from '@payload-config'
import { getEcommerce, getOrderRejection } from '@xtr-dev/payload-ecommerce'
import { randomUUID } from 'crypto'
import { type NextRequest, NextResponse } from 'next/server'
import { getPayload } from 'payload'

export async function POST(request: NextRequest) {
  const { productId, quantity, variant } = await request.json()
  const isId = typeof productId === 'string' || typeof productId === 'number'
  const isVariant = variant === undefined || typeof variant === 'string'
  // The plugin rejects any other quantity as well. Checking here answers before the database is read.
  const isQuantity = Number.isInteger(quantity) && quantity >= 1
  if (!isId || !isVariant || !isQuantity) return NextResponse.json({ error: 'Invalid request' }, { status: 400 })

  const payload = await getPayload({ config })
  // The guest session: a random id in a cookie that scripts in the page cannot read.
  const sessionId = request.cookies.get('cart-session')?.value ?? randomUUID()

  let cart
  try {
    cart = await getEcommerce(payload).cart.addToCart({ sessionId, productId, quantity, variant })
  } catch (error) {
    // getOrderRejection returns the reason when the plugin rejected the line (a variant the
    // product does not have, a product that does not exist or is not active, a cart that
    // is being checked out) and undefined for any other error.
    const rejection = getOrderRejection(error)
    if (!rejection) throw error
    // The product has variants and the request named none: send the variants to choose from.
    if (rejection.reason === 'variant_required') {
      return NextResponse.json({ error: 'Choose a variant', variants: rejection.variantChoices }, { status: 400 })
    }
    return NextResponse.json({ error: 'This product is not available' }, { status: 400 })
  }

  // The cart is the helper's default result: lines with picked product fields, prices and
  // availability, and no session id or stock numbers. It can go to the browser as it is.
  const response = NextResponse.json(cart)
  const thirtyDays = 60 * 60 * 24 * 30 // the lifetime of a cart
  // A `secure` cookie needs https, which a development server on http://localhost does not have.
  const secure = process.env.NODE_ENV === 'production'
  response.cookies.set('cart-session', sessionId, { httpOnly: true, maxAge: thirtyDays, path: '/', sameSite: 'lax', secure })
  return response
}
```

The second route creates the order from the cart that belongs to the cookie:

```typescript
// app/api/checkout/route.ts
import config from '@payload-config'
import { getEcommerce, getOrderRejection } from '@xtr-dev/payload-ecommerce'
import { type NextRequest, NextResponse } from 'next/server'
import { getPayload } from 'payload'

export async function POST(request: NextRequest) {
  const { couponCode, email, shippingAddress } = await request.json()
  const isAddress = typeof shippingAddress === 'object' && shippingAddress !== null
  const isCode = couponCode === undefined || typeof couponCode === 'string'
  if (!isAddress || !isCode) return NextResponse.json({ error: 'Invalid request' }, { status: 400 })

  const payload = await getPayload({ config })
  const ecommerce = getEcommerce(payload)

  // The cart is found from the cookie. A cart id from the request body is never used.
  const sessionId = request.cookies.get('cart-session')?.value
  const cart = sessionId ? await ecommerce.cart.getCart(undefined, sessionId) : null
  if (!cart?.items.length) return NextResponse.json({ error: 'Your cart is empty' }, { status: 400 })

  try {
    const order = await ecommerce.orders.createOrderFromCart({
      cartId: cart.id,
      // Only the coupon code, the email and the address come from the customer. Payload
      // validates them and drops address fields the orders collection does not have.
      // Amounts and statuses are decided here.
      orderData: { couponCode, customerEmail: email, shipping: 500, shippingAddress },
    })
    // The access token goes to the customer who placed the order, for their order link.
    const { accessToken, orderNumber, total } = order
    return NextResponse.json({ accessToken, orderNumber, total })
  } catch (error) {
    // A validation error means that no order was created, so the customer may try again.
    if ((error as Error).name !== 'ValidationError') throw error
    // A rejection has a reason, such as 'out_of_stock' or 'expired'. Any other validation
    // error is a missing address field or a malformed email address.
    const reason = getOrderRejection(error)?.reason ?? 'invalid_order'
    // Double submit: createOrderFromCart claims the cart, so a second request for the same
    // cart gets one of these two reasons and creates no order.
    if (reason === 'checkout_in_progress' || reason === 'already_ordered') {
      return NextResponse.json({ error: 'This order is already being placed' }, { status: 409 })
    }
    return NextResponse.json({ error: `Order rejected: ${reason}` }, { status: 400 })
  }
}
```

`createOrderFromCart` claims the cart before it reads the lines, so of three checkout requests sent at the same moment, one gets the order and two get status 409. A request that is rejected for another reason gives the cart back, and the customer can try again.

When the order is created and emptying the cart then fails, the order is still returned. [Double submits and a failed cart update](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#double-submits-and-a-failed-cart-update) describes the claim, how long it holds after a crash, and what a cart change during a checkout does.

For a signed-in customer the cart belongs to the user, not to a cookie. Take the user from the request, pass `userId: user.id` to `addToCart`, and in the checkout route find the cart the same way:

```typescript
const { user } = await payload.auth({ headers: request.headers })
if (!user) return NextResponse.json({ error: 'Sign in first' }, { status: 401 })
const cart = await ecommerce.cart.getCart(user.id)
```

The rest of the route stays the same. The order's `user` is taken from the cart, not from `orderData`. `owner` is not needed here, because `getCart(user.id)` only returns that user's cart. Pass `owner: { userId: user.id }` to `createOrderFromCart` when the cart id comes from the request.

## Guest checkout and order links

An order created from a guest cart has no `user`. `customerEmail` is optional, so pass it in `orderData` to be able to reach the customer. Guest carts and guest orders cannot be read through REST or GraphQL except by a shop admin, so a guest gets back to their order with its [access token](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/concepts.md). Put the token in the link you give the customer, and look the order up with it:

```typescript
// In the browser, with the JSON that the checkout route answered:
window.location.assign(`/orders/${orderNumber}?token=${accessToken}`)

// In the server component of the order page, with both values straight from the URL:
const order = await getEcommerce(payload).orders.getOrderByToken({ orderNumber, token })
if (!order) notFound() // from 'next/navigation'
```

`order.items` holds the lines to show: each has `quantity`, `price`, `total`, `variant` and the `product` as `{ id, title, slug, sku, images }`.

`getOrderByToken` returns `null` for a wrong token and for an order that does not exist alike, so order numbers cannot be probed. Whoever has the link can see the order, and the plugin does not expire or rotate tokens. [Order access tokens](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/helpers.md#order-access-tokens) lists where the token can and cannot be read.
