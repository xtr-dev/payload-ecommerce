import type { Payment, RefundPaymentArgs } from '@xtr-dev/payload-billing'
import type {
  CollectionAfterChangeHook,
  CollectionConfig,
  Config,
  Endpoint,
  Payload,
  PayloadRequest,
  Plugin,
  Where,
} from 'payload'

import { deferUntilCommitted } from '@xtr-dev/payload-tx'

import type { DocumentId } from '../lib/relationships.js'
import type { EcommerceCustomConfig } from '../lib/slugs.js'

import { toDocumentId } from '../lib/ids.js'
import { getRelationshipId } from '../lib/relationships.js'
import { ECOMMERCE_CUSTOM_KEY } from '../lib/slugs.js'

const PACKAGE_NAME = '@xtr-dev/payload-ecommerce/billing'

/**
 * Set this key in the `context` of a payment write to leave the payment's order alone, for
 * example when you correct a payment by hand.
 */
export const SKIP_ORDER_SYNC = 'ecommerceBillingSkipOrderSync'

/** Path of the refund button in a host's import map. */
export const REFUND_ORDER_BUTTON_PATH = '@xtr-dev/payload-ecommerce/billing/client#RefundOrderButton'

/** What the `access` option is called with. */
export interface RefundAccessArgs {
  /** The order to refund, read at depth 0 without access control. */
  order: Record<string, unknown> & { id: DocumentId }
  req: PayloadRequest
}

/** Decides whether the user of `req` may refund `order`. */
export type RefundAccess = (args: RefundAccessArgs) => boolean | Promise<boolean>

export interface EcommerceBillingOptions {
  /**
   * Who may refund an order through `POST /api/<orders>/:id/refund` and its button. Default: whoever
   * the orders collection's own `access.update` lets update that order (with the plugin's default
   * access, the shop admins of the `isAdmin` option).
   */
  access?: RefundAccess
  /**
   * Leave the `order` field and the `refundOrder` button in place, but add no hooks and no
   * endpoint. The database schema stays the same.
   */
  disabled?: boolean
  /**
   * Slug of billing's payments collection, when `billingPlugin` was given another one through
   * `collections.payments`. Default: `'payments'`.
   */
  paymentsCollection?: string
}

/** Payment statuses that still have money left to refund. */
const REFUNDABLE_PAYMENT_STATUSES = ['succeeded', 'partially_refunded']

type OrderDoc = Record<string, unknown> & { id: DocumentId; orderNumber?: null | string; paymentStatus?: string; status?: string }

/**
 * Loads `refundPayment` only when it is called, so the entry can be imported (for its types or
 * the plugin) before billing has initialized, and the import is resolved where billing is.
 */
const refund = async (payload: Payload, args: RefundPaymentArgs) => {
  const { refundPayment } = await import('@xtr-dev/payload-billing')
  return refundPayment(payload, args)
}

/** The key that makes a repeated refund of an order's payment return the first refund. */
const orderRefundKey = (orderId: DocumentId, paymentId: DocumentId) => `order-${orderId}-payment-${paymentId}`

/** The key of the refund of a payment that arrived for an order that was already cancelled. */
const latePaymentRefundKey = (paymentId: DocumentId) => `late-payment-${paymentId}`

/**
 * Refunds a payment that succeeded for an order that was cancelled before it arrived (it sat
 * unpaid and a job released its stock, or an admin cancelled it). The order cannot be honoured,
 * so the money goes back.
 *
 * `refundPayment` must not run inside an open transaction: it commits a reservation before it asks
 * the provider to pay, and on a database with row locks it would wait forever on the payment this
 * request has just changed. It therefore runs once the request's transaction has committed, and
 * at once on a database without transactions, where the payment's status is already stored. The
 * idempotency key makes a repeated provider callback return the same refund.
 */
const refundLatePayment = async (req: PayloadRequest, payment: Payment, order: OrderDoc): Promise<void> => {
  const { payload } = req
  payload.logger.warn(`${PACKAGE_NAME}: payment ${payment.id} arrived for cancelled order ${order.orderNumber ?? order.id}; refunding it`)

  const work = async () => {
    try {
      await refund(payload, {
        description: `Order ${order.orderNumber ?? order.id} was cancelled before its payment arrived`,
        idempotencyKey: latePaymentRefundKey(payment.id),
        paymentId: payment.id,
        reason: 'other',
      })
    } catch (error) {
      payload.logger.error({ err: error, msg: `${PACKAGE_NAME}: refund of late payment ${payment.id} failed` })
    }
  }

  const deferral = await deferUntilCommitted(payload, req, work)
  if (deferral.status === 'no-transaction') {
    await work()
  } else if (deferral.status === 'transaction-ended') {
    payload.logger.error(
      `${PACKAGE_NAME}: late payment ${payment.id} was not refunded: the request's transaction ended before the payment was stored`,
    )
  }
}

/**
 * Applies a payment's status change to the order in its `order` field, inside the request that
 * changed the payment (provider webhook, test provider callback, refund), so the order update
 * shares its transaction. Stock and coupon use follow the order's `status`, through the orders
 * collection's own hooks:
 *
 * - `succeeded` for a `pending` order: `processing` and `paid`, with the provider and its payment id.
 * - `failed` or `canceled` for a `pending` order: `cancelled` and `failed`, which releases the
 *   stock and coupon use the order held.
 * - `refunded` for a paid order: `refunded`, which releases them. A partial refund changes nothing.
 * - `refunded` for a cancelled order (a late payment, see `refundLatePayment`): only `paymentStatus`.
 * - `succeeded` for a `cancelled` order: the payment is refunded.
 */
const createSyncOrder =
  (ordersSlug: string): CollectionAfterChangeHook =>
  async ({ context, doc, operation, previousDoc, req }) => {
    if (context?.[SKIP_ORDER_SYNC]) {
      return doc
    }
    const payment = doc as Payment & { order?: unknown }
    const before = operation === 'create' ? null : (previousDoc as Payment | undefined)?.status
    if (before === payment.status) {
      return doc
    }
    const orderId = getRelationshipId(payment.order)
    if (orderId === undefined) {
      return doc
    }

    const order = (await req.payload.findByID({
      collection: ordersSlug,
      depth: 0,
      disableErrors: true,
      id: orderId,
      overrideAccess: true,
      req,
    })) as null | OrderDoc
    if (!order) {
      return doc
    }

    let next: null | Record<string, unknown> = null
    if (payment.status === 'succeeded' && order.status === 'pending') {
      next = { paymentId: String(payment.providerId), paymentMethod: payment.provider, paymentStatus: 'paid', status: 'processing' }
    } else if ((payment.status === 'failed' || payment.status === 'canceled') && order.status === 'pending') {
      next = { paymentStatus: 'failed', status: 'cancelled' }
    } else if (payment.status === 'refunded' && order.paymentStatus === 'paid') {
      next = { paymentStatus: 'refunded', status: 'refunded' }
    } else if (payment.status === 'refunded' && order.status === 'cancelled' && order.paymentStatus !== 'refunded') {
      next = { paymentStatus: 'refunded' }
    }
    if (next) {
      await req.payload.update({ collection: ordersSlug, data: next, id: order.id, overrideAccess: true, req })
    }

    if (payment.status === 'succeeded' && order.status === 'cancelled') {
      await refundLatePayment(req, payment, order)
    }
    return doc
  }

/**
 * The default `access`: the orders collection's own `update` access for this order. A rule that
 * returns a query allows the refund when the order matches it.
 */
const defaultRefundAccess =
  (ordersSlug: string): RefundAccess =>
  async ({ order, req }) => {
    const update = req.payload.collections[ordersSlug]?.config.access?.update
    if (!update) {
      return Boolean(req.user)
    }
    const result = await update({ id: order.id, req } as Parameters<typeof update>[0])
    if (typeof result === 'boolean') {
      return result
    }
    if (!result) {
      return false
    }
    const { totalDocs } = await req.payload.count({
      collection: ordersSlug,
      overrideAccess: true,
      req,
      where: { and: [{ id: { equals: order.id } }, result] },
    })
    return totalDocs > 0
  }

const json = (body: unknown, status = 200) => Response.json(body, { status })

/**
 * `POST /api/<orders>/:id/refund`: refunds the order's paid payment in full through its provider.
 * The payment then becomes `refunded`, which marks the order refunded and releases its stock and
 * coupon use (see `createSyncOrder`). Answers 403 when `access` refuses, 404 for an unknown order,
 * 409 when the order has no paid payment, and 400 when billing refuses the refund.
 */
const createRefundEndpoint = (ordersSlug: string, paymentsSlug: string, access: RefundAccess): Endpoint => ({
  handler: async (req) => {
    const { payload } = req
    const rawId = req.routeParams?.id
    const id = toDocumentId(payload, ordersSlug, typeof rawId === 'string' || typeof rawId === 'number' ? rawId : undefined)
    if (!req.user) {
      return json({ error: 'You are not allowed to refund this order.' }, 403)
    }
    const order =
      id === undefined
        ? null
        : ((await payload
            .findByID({ collection: ordersSlug, depth: 0, disableErrors: true, id, overrideAccess: true })
            .catch(() => null)) as null | OrderDoc)
    if (!order) {
      return json({ error: 'Order not found.' }, 404)
    }
    if (!(await access({ order, req }))) {
      return json({ error: 'You are not allowed to refund this order.' }, 403)
    }

    // The newest payment that still has money left, otherwise the newest refunded one: a repeated
    // request for an order that was refunded here then gets the same refund back.
    const findPayment = async (statuses: string[]) =>
      (
        await payload.find({
          collection: paymentsSlug,
          depth: 0,
          limit: 1,
          overrideAccess: true,
          sort: '-createdAt',
          where: { and: [{ order: { equals: order.id } }, { status: { in: statuses } }] },
        })
      ).docs[0] as Payment | undefined
    const payment =
      (await findPayment(REFUNDABLE_PAYMENT_STATUSES)) ?? (await findPayment(['refunded']))
    if (!payment) {
      return json({ error: 'This order has no paid payment.' }, 409)
    }

    try {
      const result = await refund(payload, {
        description: `Refund for order ${order.orderNumber ?? order.id}`,
        idempotencyKey: orderRefundKey(order.id, payment.id),
        paymentId: payment.id,
        reason: 'requested_by_customer',
      })
      const after = (await payload.findByID({ collection: ordersSlug, depth: 0, id: order.id, overrideAccess: true })) as OrderDoc
      return json({
        order: { paymentStatus: after.paymentStatus, status: after.status },
        refund: { id: result.id, amount: result.amount, failureReason: result.failureReason ?? null, status: result.status },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Refund failed.'
      // A payment refunded in full somewhere else has nothing left for this order's refund.
      if (payment.status === 'refunded') {
        return json({ error: 'This order has no paid payment left to refund.' }, 409)
      }
      // A concurrent request holds the reservation of this refund; the button may be pressed again.
      if (/concurrent|in progress|already/i.test(message)) {
        return json({ error: message }, 409)
      }
      return json({ error: message }, 400)
    }
  },
  method: 'post',
  path: '/:id/refund',
})

const findCollection = (config: Config, slug: string): CollectionConfig | undefined =>
  (config.collections || []).find((collection) => collection.slug === slug)

/**
 * Connects @xtr-dev/payload-ecommerce to @xtr-dev/payload-billing. Add it to `plugins` after both
 * `payloadEcommerce` and `billingPlugin`:
 *
 * - billing's payments get an `order` relationship to the shop's orders;
 * - a payment's status changes drive its order (paid, failed and cancelled, refunded);
 * - a payment that succeeds for an order that was cancelled first is refunded;
 * - orders get `POST /api/<orders>/:id/refund` and a "Refund order" button in the admin sidebar.
 */
export const ecommerceBilling =
  (options: EcommerceBillingOptions = {}): Plugin =>
  (config) => {
    const custom = config.custom?.[ECOMMERCE_CUSTOM_KEY] as Partial<EcommerceCustomConfig> | undefined
    const ordersSlug = custom?.slugs?.orders
    if (!ordersSlug || !findCollection(config, ordersSlug)) {
      throw new Error(`${PACKAGE_NAME}: add ecommerceBilling() to plugins after payloadEcommerce().`)
    }
    const paymentsSlug = options.paymentsCollection ?? 'payments'
    if (!findCollection(config, paymentsSlug)) {
      throw new Error(
        `${PACKAGE_NAME}: there is no "${paymentsSlug}" collection. Add ecommerceBilling() to plugins after billingPlugin(), ` +
          "and pass `paymentsCollection` when billing's payments collection has another slug.",
      )
    }
    const enabled = !options.disabled
    const access = options.access ?? defaultRefundAccess(ordersSlug)

    return {
      ...config,
      collections: (config.collections || []).map((collection) => {
        if (collection.slug === paymentsSlug) {
          return {
            ...collection,
            fields: [
              ...collection.fields,
              {
                name: 'order',
                type: 'relationship',
                admin: { description: 'The shop order this payment is for.', position: 'sidebar' },
                index: true,
                relationTo: ordersSlug,
              },
            ],
            hooks: enabled
              ? { ...collection.hooks, afterChange: [...(collection.hooks?.afterChange || []), createSyncOrder(ordersSlug)] }
              : collection.hooks,
          }
        }
        if (collection.slug === ordersSlug) {
          return {
            ...collection,
            endpoints: enabled
              ? [...(collection.endpoints || []), createRefundEndpoint(ordersSlug, paymentsSlug, access)]
              : collection.endpoints,
            fields: [
              ...collection.fields,
              {
                name: 'refundOrder',
                type: 'ui',
                admin: { components: { Field: REFUND_ORDER_BUTTON_PATH }, disabled: !enabled, position: 'sidebar' },
              },
            ],
          }
        }
        return collection
      }),
    }
  }
