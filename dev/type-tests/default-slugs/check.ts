// Compiled by `pnpm test:types` against the built declarations in dist, as a host that
// has generated Payload types (dev/payload-types.ts) and uses the plugin's default slugs.
// Nothing here runs; the file passes when it compiles.
import type {
  AddToCartParams,
  ApplyCouponResult,
  CartLineAvailability,
  CartView,
  CartViewProduct,
  CartViewVariant,
  CheckLineOptions,
  CouponPreview,
  CouponRefusalReason,
  CouponType,
  CreateOrderFromCartParams,
  DocumentId,
  EcommerceHelpers,
  InventoryOptions,
  LineOrderRejection,
  OrderLineImage,
  OrderLineProduct,
  OrderResult,
  RemoveFromCartParams,
  UpdateCartItemParams,
  UpdateOrderStatusParams,
} from '@xtr-dev/payload-ecommerce'
import type { PaginatedDocs, Payload } from 'payload'

import { getEcommerce, getOrderRejection, isSameCartLine, useEcommerce } from '@xtr-dev/payload-ecommerce'

import type { Cart, Coupon, Order, Product } from '../../payload-types.js'

import { type Equal, expectTrue } from '../expect.js'

declare const payload: Payload

const ecommerce = getEcommerce(payload)
type Result<TFunction extends (...args: never[]) => unknown> = Awaited<ReturnType<TFunction>>

// Without options a cart helper returns the customer-safe cart, whose id has the type of
// the generated cart's id. (`ReturnType` reads the last overload, which is that call.)
expectTrue<Equal<Result<typeof ecommerce.cart.addToCart>, CartView<number>>>()
expectTrue<Equal<Result<typeof ecommerce.cart.updateCartItem>, CartView<number>>>()
expectTrue<Equal<Result<typeof ecommerce.cart.removeFromCart>, CartView<number>>>()
expectTrue<Equal<Result<typeof ecommerce.cart.clearCart>, CartView<number>>>()
// Every document comes back as the generated type of its collection, without a cast.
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
expectTrue<Equal<Result<typeof ecommerce.cart.getCart>, CartView<number> | null>>()
expectTrue<Equal<Result<typeof ecommerce.coupons.findCouponByCode>, Coupon | null>>()
expectTrue<Equal<Result<typeof ecommerce.orders.getOrderByToken>, null | OrderResult<Order>>>()

// The exported helper type and the deprecated alias carry the same types.
expectTrue<Equal<typeof ecommerce, EcommerceHelpers>>()
expectTrue<Equal<ReturnType<typeof useEcommerce>, EcommerceHelpers>>()

// The parameter types of the helpers can be imported by name, so a host can type a
// function of its own that builds or passes on a helper's argument.
type Argument<TFunction extends (...args: never[]) => unknown, TIndex extends number = 0> = Parameters<TFunction>[TIndex]
expectTrue<Equal<Argument<typeof ecommerce.cart.addToCart>, AddToCartParams>>()
expectTrue<Equal<Argument<typeof ecommerce.cart.updateCartItem>, UpdateCartItemParams>>()
expectTrue<Equal<Argument<typeof ecommerce.cart.removeFromCart>, RemoveFromCartParams>>()
expectTrue<Equal<Argument<typeof ecommerce.orders.createOrderFromCart>, CreateOrderFromCartParams>>()
expectTrue<Equal<Argument<typeof ecommerce.orders.updateOrderStatus>, UpdateOrderStatusParams>>()
expectTrue<Equal<Argument<typeof ecommerce.products.checkInventory, 3>, InventoryOptions | undefined>>()
expectTrue<Equal<Result<typeof ecommerce.products.checkLine>, LineOrderRejection | null>>()
expectTrue<Equal<Argument<typeof ecommerce.products.checkLine, 2>, CheckLineOptions | undefined>>()
expectTrue<Equal<Argument<typeof ecommerce.products.reduceInventory, 3>, InventoryOptions | undefined>>()
expectTrue<Equal<Argument<typeof ecommerce.products.restoreInventory, 3>, InventoryOptions | undefined>>()

// The cart helpers return picked fields by default and the cart document with
// `fullDocument: true`, and the type follows the option.
export const cartResult = async (): Promise<void> => {
  const params = { productId: 1, quantity: 1, sessionId: 'session' }
  const line = { cartId: 1, productId: 1 }

  const cart = await ecommerce.cart.addToCart(params)
  expectTrue<Equal<typeof cart, CartView<number>>>()
  expectTrue<Equal<typeof cart.id, number>>()
  expectTrue<Equal<typeof cart.subtotal, number>>()
  expectTrue<Equal<(typeof cart.items)[number]['product'], CartViewProduct>>()
  expectTrue<Equal<(typeof cart.items)[number]['variant'], CartViewVariant | undefined>>()
  expectTrue<Equal<(typeof cart.items)[number]['availability'], CartLineAvailability>>()
  expectTrue<Equal<(typeof cart.items)[number]['product']['available'], boolean>>()
  // Optional, because a shop with `maxQuantityCap: false` has none.
  expectTrue<Equal<(typeof cart.items)[number]['maxQuantity'], number | undefined>>()
  expectTrue<Equal<(typeof cart.items)[number]['product']['maxQuantity'], number | undefined>>()
  expectTrue<Equal<NonNullable<(typeof cart.items)[number]['variant']>['maxQuantity'], number | undefined>>()

  // isSameCartLine takes a line of the default result and a line of the cart document.
  expectTrue<Equal<ReturnType<typeof isSameCartLine>, boolean>>()
  void isSameCartLine(cart.items[0], 1, 'Large')
  void isSameCartLine(cart.items[0], 1, cart.items[0].variant?.name)
  void isSameCartLine({ product: 1, variant: 'Large' }, 1, 'Large')
  void isSameCartLine({ product: { id: 1 }, variant: null }, '1')
  // @ts-expect-error -- the variant to look for is a name, not the variant of a line.
  void isSameCartLine(cart.items[0], 1, cart.items[0].variant)
  // @ts-expect-error -- a line's variant is a name or an object with a name.
  void isSameCartLine({ product: 1, variant: 5 }, 1)
  // @ts-expect-error -- the session id is not part of the default result.
  void cart.sessionId
  // @ts-expect-error -- neither is the cart's user.
  void cart.user
  // @ts-expect-error -- the product's stock is not part of the default result.
  void cart.items[0].product.inventory

  const readCart = async () => await ecommerce.cart.getCart(undefined, 'session')
  const explicitlySafe = await ecommerce.cart.updateCartItem({ ...line, quantity: 2 }, { fullDocument: false })
  const fullAdd = await ecommerce.cart.addToCart(params, { fullDocument: true })
  const fullGet = await ecommerce.cart.getCart(undefined, 'session', { fullDocument: true })
  const fullUpdate = await ecommerce.cart.updateCartItem({ ...line, quantity: 2 }, { fullDocument: true })
  const fullRemove = await ecommerce.cart.removeFromCart(line, { fullDocument: true })
  const fullClear = await ecommerce.cart.clearCart(1, undefined, { fullDocument: true })
  expectTrue<Equal<Awaited<ReturnType<typeof readCart>>, CartView<number> | null>>()
  expectTrue<Equal<typeof explicitlySafe, CartView<number>>>()

  // With the option every helper returns the generated cart document.
  expectTrue<Equal<typeof fullAdd, Cart>>()
  expectTrue<Equal<typeof fullGet, Cart | null>>()
  expectTrue<Equal<typeof fullUpdate, Cart>>()
  expectTrue<Equal<typeof fullRemove, Cart>>()
  expectTrue<Equal<typeof fullClear, Cart>>()
  void fullAdd.sessionId

  // @ts-expect-error -- the option is the boolean `true`, so a value from a query string does not compile.
  await ecommerce.cart.addToCart(params, { fullDocument: 'true' })
  // @ts-expect-error -- and it is not one of the parameters.
  await ecommerce.cart.addToCart({ ...params, fullDocument: true })
}

// validateCoupon returns the outcome without the coupon document by default.
export const couponPreview = async (): Promise<void> => {
  const preview = await ecommerce.coupons.validateCoupon({ cartTotal: 100, code: 'SAVE10' })
  expectTrue<Equal<typeof preview, CouponPreview>>()
  expectTrue<Equal<typeof preview.code, string>>()
  // Reading the refusal fields needs no narrowing.
  expectTrue<Equal<typeof preview.error, string | undefined>>()
  // @ts-expect-error -- the coupon document is not part of the default result.
  void preview.coupon

  if (preview.valid) {
    expectTrue<Equal<typeof preview.type, CouponType>>()
    expectTrue<Equal<typeof preview.value, number | undefined>>()
    expectTrue<Equal<typeof preview.reason, undefined>>()
  } else {
    expectTrue<Equal<typeof preview.reason, CouponRefusalReason>>()
    expectTrue<Equal<typeof preview.minPurchase, number | undefined>>()
    expectTrue<Equal<typeof preview.type, undefined>>()
  }

  const applied = await ecommerce.coupons.applyCoupon('SAVE10', 100)
  expectTrue<Equal<typeof applied, CouponPreview>>()
  const appliedFull = await ecommerce.coupons.applyCoupon('SAVE10', 100, undefined, undefined, undefined, {
    fullDocument: true,
  })
  expectTrue<Equal<typeof appliedFull, ApplyCouponResult<Coupon>>>()

  // @ts-expect-error -- the option is the boolean `true`.
  await ecommerce.coupons.validateCoupon({ cartTotal: 100, code: 'SAVE10' }, { fullDocument: 'true' })
}

// With `fullDocument: true` the result carries the generated coupon document.
export const couponResult = async (): Promise<void> => {
  const result = await ecommerce.coupons.validateCoupon({ cartTotal: 100, code: 'SAVE10' }, { fullDocument: true })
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
expectTrue<Equal<Result<typeof extended.cart.getCart>, CartView<number> | null>>()

// An order from the helpers never holds the user, coupon or product documents: the
// relationships are ids, and a line's product is the short form for an order page.
export const orderResult = async (): Promise<void> => {
  const order = await ecommerce.orders.getOrder(1)

  expectTrue<Equal<typeof order.user, null | number | undefined>>()
  expectTrue<Equal<typeof order.coupon, null | number | undefined>>()
  // The code of that coupon, which the order document itself does not hold.
  expectTrue<Equal<typeof order.couponCode, string | undefined>>()
  expectTrue<Equal<(typeof order.items)[number]['product'], OrderLineProduct<number>>>()
  expectTrue<Equal<(typeof order.items)[number]['product']['images'], OrderLineImage[] | undefined>>()
  // The order's own fields and the rest of a line keep their generated types.
  expectTrue<Equal<typeof order.total, Order['total']>>()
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
      | 'variant_required'
      | CouponRefusalReason
    >
  >()

  if (rejection.type === 'stock') {
    expectTrue<Equal<typeof rejection.product, DocumentId>>()
    expectTrue<Equal<typeof rejection.available, number | undefined>>()
    expectTrue<Equal<typeof rejection.variant, string | undefined>>()
  } else if (rejection.type === 'line') {
    expectTrue<
      Equal<
        typeof rejection.reason,
        'invalid_quantity' | 'product_unavailable' | 'unknown_variant' | 'variant_required'
      >
    >()
    expectTrue<Equal<typeof rejection.product, DocumentId>>()
    expectTrue<Equal<typeof rejection.variant, string | undefined>>()
    expectTrue<Equal<typeof rejection.quantity, number | undefined>>()
    expectTrue<Equal<typeof rejection.variantChoices, CartViewVariant[] | undefined>>()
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

// A direct create through the Local API may leave out what the plugin sets on save: the
// order total (computed by a hook) and the order status, payment status and coupon status
// (default values). The database columns stay NOT NULL; only the generated types mark the
// four fields optional.
export const directCreate = async (): Promise<void> => {
  await payload.create({
    collection: 'orders',
    data: {
      items: [{ price: 10, product: 1, quantity: 1, total: 10 }],
      shippingAddress: { address1: 'Main Street 1', city: 'Utrecht', country: 'NL', firstName: 'Ada', lastName: 'Lovelace' },
      subtotal: 10,
    },
  })
  await payload.create({ collection: 'coupons', data: { code: 'TEN', type: 'fixed', value: 10 } })
}
