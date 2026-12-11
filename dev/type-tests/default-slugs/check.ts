// Compiled by `pnpm test:types` against the built declarations in dist, as a host that
// has generated Payload types (dev/payload-types.ts) and uses the plugin's default slugs.
// Nothing here runs; the file passes when it compiles.
import type {
  ApplyCouponResult,
  CouponRefusalReason,
  DocumentId,
  EcommerceHelpers,
  OrderLineImage,
  OrderLineProduct,
  OrderResult,
} from '@xtr-dev/payload-ecommerce'
import type { PaginatedDocs, Payload } from 'payload'

import { getEcommerce, getOrderRejection, useEcommerce } from '@xtr-dev/payload-ecommerce'

import type { Cart, Coupon, Order, Product } from '../../payload-types.js'

import { type Equal, expectTrue } from '../expect.js'

declare const payload: Payload

const ecommerce = getEcommerce(payload)
type Result<TFunction extends (...args: never[]) => unknown> = Awaited<ReturnType<TFunction>>

// Every document comes back as the generated type of its collection, without a cast.
expectTrue<Equal<Result<typeof ecommerce.cart.addToCart>, Cart>>()
expectTrue<Equal<Result<typeof ecommerce.cart.updateCartItem>, Cart>>()
expectTrue<Equal<Result<typeof ecommerce.cart.removeFromCart>, Cart>>()
expectTrue<Equal<Result<typeof ecommerce.cart.clearCart>, Cart>>()
expectTrue<Equal<Result<typeof ecommerce.orders.createOrderFromCart>, OrderResult<Order>>>()
expectTrue<Equal<Result<typeof ecommerce.orders.updateOrderStatus>, OrderResult<Order>>>()
expectTrue<Equal<Result<typeof ecommerce.orders.getOrder>, OrderResult<Order>>>()
expectTrue<Equal<Result<typeof ecommerce.orders.getUserOrders>, PaginatedDocs<OrderResult<Order>>>>()
expectTrue<Equal<Result<typeof ecommerce.products.getProduct>, Product>>()
expectTrue<Equal<Result<typeof ecommerce.products.getProducts>, PaginatedDocs<Product>>>()
expectTrue<Equal<Result<typeof ecommerce.products.reduceInventory>, Product>>()
expectTrue<Equal<Result<typeof ecommerce.products.restoreInventory>, Product>>()
expectTrue<Equal<Result<typeof ecommerce.coupons.incrementCouponUsage>, Coupon>>()
expectTrue<Equal<Result<typeof ecommerce.coupons.decrementCouponUsage>, Coupon>>()

// The lookups that can find nothing say so.
expectTrue<Equal<Result<typeof ecommerce.cart.getCart>, Cart | null>>()
expectTrue<Equal<Result<typeof ecommerce.coupons.findCouponByCode>, Coupon | null>>()
expectTrue<Equal<Result<typeof ecommerce.orders.getOrderByToken>, null | OrderResult<Order>>>()

// The exported helper type and the deprecated alias carry the same types.
expectTrue<Equal<typeof ecommerce, EcommerceHelpers>>()
expectTrue<Equal<ReturnType<typeof useEcommerce>, EcommerceHelpers>>()

export const couponResult = async (): Promise<void> => {
  const result = await ecommerce.coupons.validateCoupon({ cartTotal: 100, code: 'SAVE10' })
  expectTrue<Equal<typeof result, ApplyCouponResult<Coupon>>>()
  expectTrue<Equal<ApplyCouponResult, ApplyCouponResult<Coupon>>>()

  // Reading the refusal fields needs no narrowing.
  expectTrue<Equal<typeof result.error, string | undefined>>()

  if (result.valid) {
    expectTrue<Equal<typeof result.coupon, Coupon>>()
    expectTrue<Equal<typeof result.reason, undefined>>()
  } else {
    expectTrue<Equal<typeof result.coupon, Coupon | undefined>>()
    expectTrue<Equal<typeof result.error, string>>()
    expectTrue<Equal<typeof result.minPurchase, number | undefined>>()
    // @ts-expect-error -- a refusal reason outside the union does not compile.
    expectTrue<Equal<typeof result.reason, 'unknown_reason'>>()
  }
}

// Products that are not for sale are asked for with a boolean, which text from a request is not.
export const productStatus = async (): Promise<void> => {
  await ecommerce.products.getProduct(1, { allowAnyStatus: true })
  await ecommerce.products.getProducts({ allowAnyStatus: true, status: 'draft' })
  // @ts-expect-error -- the option is a boolean, so a value from a query string does not compile.
  await ecommerce.products.getProducts({ allowAnyStatus: 'true', status: 'draft' })
}

// A named document type wins over the generated one, per collection.
interface ExtendedOrder extends Order {
  giftMessage: string
}
const extended = getEcommerce<{ orders: ExtendedOrder }>(payload)
expectTrue<Equal<Result<typeof extended.orders.getOrder>, OrderResult<ExtendedOrder>>>()
expectTrue<Equal<Result<typeof extended.cart.getCart>, Cart | null>>()

// An order from the helpers never holds the user, coupon or product documents: the
// relationships are ids, and a line's product is the short form for an order page.
export const orderResult = async (): Promise<void> => {
  const order = await ecommerce.orders.getOrder(1)

  expectTrue<Equal<typeof order.user, null | number | undefined>>()
  expectTrue<Equal<typeof order.coupon, null | number | undefined>>()
  expectTrue<Equal<(typeof order.items)[number]['product'], OrderLineProduct<number>>>()
  expectTrue<Equal<(typeof order.items)[number]['product']['images'], OrderLineImage[] | undefined>>()
  // The order's own fields and the rest of a line keep their generated types.
  expectTrue<Equal<typeof order.total, number>>()
  expectTrue<Equal<typeof order.status, Order['status']>>()
  expectTrue<Equal<typeof order.shippingAddress, Order['shippingAddress']>>()
  expectTrue<Equal<(typeof order.items)[number]['variant'], null | string | undefined>>()
  expectTrue<Equal<typeof extendedOrder.giftMessage, string>>()

  // @ts-expect-error -- the product's stock is not part of an order result.
  void order.items[0].product.inventory
  // @ts-expect-error -- the user is an id, not a document with an email.
  void order.user?.email
}
declare const extendedOrder: Result<typeof extended.orders.getOrder>

export const orderRejection = (error: unknown): void => {
  const rejection = getOrderRejection(error)
  if (!rejection) {
    return
  }

  // `reason` can be switched on without looking at `type` first.
  expectTrue<
    Equal<
      typeof rejection.reason,
      | 'already_ordered'
      | 'checkout_in_progress'
      | 'invalid_quantity'
      | 'out_of_stock'
      | 'product_unavailable'
      | 'subtotal_mismatch'
      | 'unknown_variant'
      | CouponRefusalReason
    >
  >()

  if (rejection.type === 'stock') {
    expectTrue<Equal<typeof rejection.product, DocumentId>>()
    expectTrue<Equal<typeof rejection.available, number | undefined>>()
    expectTrue<Equal<typeof rejection.variant, string | undefined>>()
  } else if (rejection.type === 'line') {
    expectTrue<Equal<typeof rejection.reason, 'invalid_quantity' | 'product_unavailable' | 'unknown_variant'>>()
    expectTrue<Equal<typeof rejection.product, DocumentId>>()
    expectTrue<Equal<typeof rejection.variant, string | undefined>>()
    expectTrue<Equal<typeof rejection.quantity, number | undefined>>()
  } else if (rejection.type === 'amount') {
    expectTrue<Equal<typeof rejection.reason, 'subtotal_mismatch'>>()
    expectTrue<Equal<typeof rejection.expected, number>>()
    expectTrue<Equal<typeof rejection.received, number>>()
  } else if (rejection.type === 'cart') {
    expectTrue<Equal<typeof rejection.reason, 'already_ordered' | 'checkout_in_progress'>>()
  } else {
    expectTrue<Equal<typeof rejection.reason, CouponRefusalReason>>()
    expectTrue<Equal<typeof rejection.minPurchase, number | undefined>>()
  }
}

export const orderParams = async (): Promise<void> => {
  const shippingAddress = { address1: '1 Main Street', city: 'Amsterdam', country: 'NL', firstName: 'A', lastName: 'B' }

  await ecommerce.orders.createOrderFromCart({ cartId: 1, orderData: { shippingAddress } })
  // @ts-expect-error -- the address belongs in orderData, which is required.
  await ecommerce.orders.createOrderFromCart({ cartId: 1 })
  // @ts-expect-error -- there are no order fields next to cartId.
  await ecommerce.orders.createOrderFromCart({ cartId: 1, orderData: { shippingAddress }, shippingAddress })
}
