import type { Payment, RefundPaymentArgs } from '@xtr-dev/payload-billing'
import type {
  Access,
  CollectionAfterChangeHook,
  CollectionBeforeChangeHook,
  CollectionBeforeOperationHook,
  CollectionConfig,
  Config,
  Endpoint,
  FieldAccess,
  Payload,
  PayloadRequest,
  Plugin,
  Where,
} from 'payload'

import { APIError } from 'payload'

import { AtomicUpdateUnavailableError, claimUpdate, deferUntilCommitted } from '@xtr-dev/payload-tx'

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
   * Who may refund an order through `POST /api/<orders>/:id/refund` and see its button. Default:
   * the shop admins of `payloadEcommerce`'s `isAdmin` option.
   */
  access?: RefundAccess
  /**
   * Leave the `order` field and the `refundOrder` button in place, but add no hooks and no
   * endpoint. The database schema stays the same.
   */
  disabled?: boolean
  /**
   * Slug of billing's refunds collection, when `billingPlugin` was given another one through
   * `collections.refunds`. Default: `'refunds'`.
   */
  refundsCollection?: string
  /**
   * Slug of billing's payments collection, when `billingPlugin` was given another one through
   * `collections.payments`. Default: `'payments'`.
   */
  paymentsCollection?: string
}

/** Payment statuses that still have money left to refund. */
const REFUNDABLE_PAYMENT_STATUSES = ['succeeded', 'partially_refunded']

/** How many refunds of one payment the endpoint tries after earlier ones failed. */
const MAX_REFUND_ATTEMPTS = 10

/**
 * `req.context` key set when a payment is created or updated, without full access, by a user who
 * is not a shop admin. "Without full access" is every operation whose `overrideAccess` is not
 * `true`: REST, GraphQL and the admin panel leave it undefined (and still check access), the
 * Local API with `overrideAccess: false` sets it to false. The Local API sets it to `true` by
 * default, which is how provider webhooks, billing's own endpoints and host code call it, so they
 * stay trusted. Such a request may not change the status of a payment that pays an order (see
 * `createRefuseUntrustedStatusChange`), and the order sync ignores its payment changes.
 */
const UNTRUSTED_PAYMENT_WRITE = 'ecommerceBillingUntrustedPaymentWrite'

type OrderDoc = Record<string, unknown> & {
  id: DocumentId
  orderNumber?: null | string
  paymentStatus?: string
  status?: string
  user?: unknown
}

type IsAdmin = EcommerceCustomConfig['isAdmin']

/**
 * Loads `refundPayment` only when it is called, so the entry can be imported (for its types or
 * the plugin) before billing has initialized, and the import is resolved where billing is.
 */
const refund = async (payload: Payload, args: RefundPaymentArgs) => {
  const { refundPayment } = await import('@xtr-dev/payload-billing')
  return refundPayment(payload, args)
}

/** The key that makes a repeated refund of an order's payment return the first refund. */
const orderRefundKey = (orderId: DocumentId, paymentId: DocumentId, attempt: number) =>
  attempt === 1 ? `order-${orderId}-payment-${paymentId}` : `order-${orderId}-payment-${paymentId}-attempt-${attempt}`

/** The key of the refund of a payment that arrived for an order that was already cancelled. */
const latePaymentRefundKey = (paymentId: DocumentId) => `late-payment-${paymentId}`

const orderName = (order: OrderDoc) => order.orderNumber ?? String(order.id)

/**
 * Refunds a payment that succeeded for an order that was cancelled before it arrived (it sat
 * unpaid and a job released its stock, or an admin cancelled it). The order cannot be honoured,
 * so the money goes back.
 *
 * `refundPayment` must not run inside an open transaction: it commits a reservation before it asks
 * the provider to pay, and on a database with row locks it would wait forever on the payment this
 * request has just changed. It therefore runs once the request's transaction has committed, and
 * at once on a database without transactions, where the payment's status is already stored. The
 * idempotency key makes a repeated provider callback, or the two places that call this for one
 * race, return the same refund.
 */
const refundLatePayment = async (req: PayloadRequest, paymentId: DocumentId, order: OrderDoc): Promise<void> => {
  const { payload } = req
  payload.logger.warn(`${PACKAGE_NAME}: payment ${paymentId} arrived for cancelled order ${orderName(order)}; refunding it`)

  const work = async () => {
    try {
      await refund(payload, {
        description: `Order ${orderName(order)} was cancelled before its payment arrived`,
        idempotencyKey: latePaymentRefundKey(paymentId),
        paymentId,
        reason: 'other',
      })
    } catch (error) {
      payload.logger.error({ err: error, msg: `${PACKAGE_NAME}: refund of late payment ${paymentId} failed` })
    }
  }

  const deferral = await deferUntilCommitted(payload, req, work)
  if (deferral.status === 'no-transaction') {
    await work()
  } else if (deferral.status === 'transaction-ended') {
    payload.logger.error(
      `${PACKAGE_NAME}: late payment ${paymentId} was not refunded: the request's transaction ended before the payment was stored`,
    )
  }
}

/**
 * Marks the payments of untrusted API callers (see `UNTRUSTED_PAYMENT_WRITE`). `beforeOperation`
 * is the one collection hook that sees `overrideAccess`. The mark is never removed within a
 * request, so a payment change that billing makes inside such a request is ignored as well.
 */
const createMarkUntrustedWrites =
  (isAdmin: IsAdmin): CollectionBeforeOperationHook =>
  async ({ args, operation, req }) => {
    const writes = operation === 'create' || operation === 'update' || operation === 'updateByID'
    if (writes && (args as { overrideAccess?: boolean }).overrideAccess !== true && !(await isAdmin({ req }))) {
      req.context[UNTRUSTED_PAYMENT_WRITE] = true
    }
    return args
  }

/**
 * Refuses a change of `status` on a payment that pays an order, by a request that
 * `createMarkUntrustedWrites` marked. Without this, a customer who may update their own payments
 * could store `succeeded` on a payment that was never paid. The order sync would ignore it, but
 * the payment would still look paid, and a later cancel of the order would refund money that
 * never arrived. Billing 0.17 refuses API writes until the host sets `access`, so a customer gets
 * here on billing 0.16, whose default let every user of the admin users collection write, or on a
 * host that gives them write access, for example with billing's `isAdminCollectionUser`.
 */
const refuseUntrustedStatusChange: CollectionBeforeChangeHook = ({ data, operation, originalDoc, req }) => {
  if (!req.context[UNTRUSTED_PAYMENT_WRITE]) {
    return data
  }
  if (operation === 'create') {
    // Payload 3.37 runs a duplicate's create access before it loads the source document and then
    // copies the admin-only `order` field into the copy, so the create access cannot see it.
    if (getRelationshipId((data as { order?: unknown }).order) !== undefined) {
      throw new APIError('This payment belongs to an order; only shop admins can create or copy it.', 403)
    }
    return data
  }
  if (operation !== 'update') {
    return data
  }
  const before = originalDoc as (Payment & { order?: unknown }) | undefined
  const linked = getRelationshipId(before?.order) !== undefined || getRelationshipId((data as { order?: unknown }).order) !== undefined
  if (linked && data.status !== undefined && data.status !== before?.status) {
    throw new APIError('This payment belongs to an order; only shop admins can change its status.', 403)
  }
  return data
}

/**
 * Refuses a create or update of a refund, by a request that `createMarkUntrustedWrites` marked,
 * when the refunded payment pays an order. Billing applies a refund to its payment with full
 * access, so a refund a customer records would make the payment `refunded`, the order `refunded`
 * and its stock go back on sale, while no money moves. A `pending` refund would be paid out by
 * billing's sweep. A customer gets here on billing 0.16, whose default let every user of the admin
 * users collection create refunds, or on a billing 0.17 host whose `access` lets them. Shop admins
 * and code with full access, such as the refund endpoint, are not affected.
 */
const createRefuseUntrustedRefund =
  (paymentsSlug: string): CollectionBeforeChangeHook =>
  async ({ data, originalDoc, req }) => {
    if (!req.context[UNTRUSTED_PAYMENT_WRITE]) {
      return data
    }
    const paymentId = getRelationshipId((data as { payment?: unknown }).payment ?? (originalDoc as { payment?: unknown } | undefined)?.payment)
    if (paymentId === undefined) {
      return data
    }
    const payment = (await req.payload.findByID({
      collection: paymentsSlug,
      depth: 0,
      disableErrors: true,
      id: paymentId,
      overrideAccess: true,
      req,
    })) as null | { order?: unknown }
    if (getRelationshipId(payment?.order) !== undefined) {
      throw new APIError('This refund is for a payment that belongs to an order; only shop admins can create or change it.', 403)
    }
    return data
  }

/** Payments that pay no order: the `order` field is absent (MongoDB) or empty. */
const PAYMENT_WITHOUT_ORDER: Where = { or: [{ order: { exists: false } }, { order: { equals: null } }] }

/** Refunds of payments that pay no order, through the refund's `payment` relationship. */
const REFUND_WITHOUT_ORDER: Where = {
  or: [{ 'payment.order': { exists: false } }, { 'payment.order': { equals: null } }],
}

/**
 * Narrows a host's (or billing's) access function for users who are not shop admins: whatever it
 * allows, they may only act on documents that `unlinked` matches. Payload applies an access result
 * that is a query to every operation it guards (update and delete by id, by query, over REST,
 * GraphQL and the admin panel), so this closes those operations as a class rather than one path at
 * a time. Shop admins get the original result. A missing function means Payload's default, any
 * signed-in user.
 */
const restrictToUnlinked =
  (isAdmin: IsAdmin, original: Access | undefined, unlinked: Where): Access =>
  async (args) => {
    if (await isAdmin({ req: args.req })) {
      return original ? original(args) : Boolean(args.req.user)
    }
    const result = original ? await original(args) : Boolean(args.req.user)
    if (!result) {
      return false
    }
    return result === true ? unlinked : { and: [result, unlinked] }
  }

/**
 * Create access for refunds, for users who are not shop admins: whatever the original allows, not
 * for a payment that pays an order. A create cannot be narrowed by a query, so the payment named
 * in the data is read. Duplicating a refund is a create with the refund's data and is refused the
 * same way.
 */
const createRefundCreateAccess =
  (isAdmin: IsAdmin, original: Access | undefined, paymentsSlug: string): Access =>
  async (args) => {
    const result = original ? await original(args) : Boolean(args.req.user)
    if (!result || (await isAdmin({ req: args.req }))) {
      return result
    }
    const paymentId = getRelationshipId((args.data as { payment?: unknown } | undefined)?.payment)
    if (paymentId === undefined) {
      return result
    }
    const payment = (await args.req.payload.findByID({
      collection: paymentsSlug,
      depth: 0,
      disableErrors: true,
      id: paymentId,
      overrideAccess: true,
      req: args.req,
    })) as null | { order?: unknown }
    return getRelationshipId(payment?.order) === undefined ? result : false
  }

/**
 * Create access for payments, for users who are not shop admins: whatever the original allows, not
 * with an `order`. The field's own access already drops the value on a create, and the create
 * itself is refused. On a duplicate in Payload 3.37 this sees no data; `refuseUntrustedStatusChange`
 * refuses that copy.
 */
const createPaymentCreateAccess =
  (isAdmin: IsAdmin, original: Access | undefined): Access =>
  async (args) => {
    const result = original ? await original(args) : Boolean(args.req.user)
    if (!result || (await isAdmin({ req: args.req }))) {
      return result
    }
    return getRelationshipId((args.data as { order?: unknown } | undefined)?.order) === undefined ? result : false
  }

/**
 * Refuses a payment for an order whose `amount` is not the order's `total`. Both are integer
 * cents, so they are compared as they are stored. Checked when a payment is created with an
 * `order`, and when an update changes its `order` or its `amount`. It runs before billing's
 * own hooks, so no payment is opened at the provider for an amount the order does not ask
 * for. A write with `SKIP_ORDER_SYNC` in its context is not checked, for a correction by hand.
 * One payment pays one order in full: an order cannot be paid in parts.
 */
const createRefuseAmountMismatch =
  (ordersSlug: string): CollectionBeforeChangeHook =>
  async ({ context, data, operation, originalDoc, req }) => {
    if (context?.[SKIP_ORDER_SYNC]) {
      return data
    }
    const incoming = (data ?? {}) as { amount?: unknown; order?: unknown }
    const original = (operation === 'update' ? originalDoc : undefined) as { amount?: unknown; order?: unknown } | undefined
    const orderValue = 'order' in incoming ? incoming.order : original?.order
    const amount = 'amount' in incoming ? incoming.amount : original?.amount
    const orderId = getRelationshipId(orderValue)
    if (orderId === undefined) {
      return data
    }
    if (original && getRelationshipId(original.order) === orderId && original.amount === amount) {
      return data
    }
    const order = (await req.payload.findByID({
      collection: ordersSlug,
      depth: 0,
      disableErrors: true,
      id: orderId,
      overrideAccess: true,
      req,
    })) as null | (OrderDoc & { total?: unknown })
    if (order && amount !== order.total) {
      throw new APIError(
        `The payment amount (${String(amount)}) is not the total of order ${orderName(order)} (${String(order.total)}). ` +
          'Both are in cents: pass the order total as it is, without multiplying it.',
        400,
      )
    }
    return data
  }

/**
 * Applies a payment's status change to the order in its `order` field, inside the request that
 * changed the payment (provider webhook, test provider callback, refund), so the order update
 * shares its transaction. Stock and coupon use follow the order's `status`, through the orders
 * collection's own hooks:
 *
 * - `succeeded` for a `pending` order: `processing` and `paid`, with the provider and its payment id.
 *   The order is claimed first with one conditional statement (still `pending`), which on Postgres
 *   also holds the order's row until this request commits. A cancel that committed in between makes
 *   the claim fail, and the payment is refunded as a late payment.
 * - `failed` or `canceled` for a `pending` order: `cancelled` and `failed`.
 * - `refunded` for a paid order: `refunded`. A partial refund changes nothing.
 * - `refunded` for a cancelled order (a late payment): only `paymentStatus`.
 * - `succeeded` for a `cancelled` order: the payment is refunded.
 *
 * Ignored: changes made by untrusted API callers. The `order` field itself is the link: only shop
 * admins and code with full access can set it, so no other link (an invoice, metadata) is consulted.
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
    const { payload } = req
    if (req.context[UNTRUSTED_PAYMENT_WRITE]) {
      payload.logger.warn(
        `${PACKAGE_NAME}: payment ${payment.id} became ${payment.status} through a user who is not a shop admin; its order is left as it is`,
      )
      return doc
    }

    const readOrder = async () =>
      (await payload.findByID({ collection: ordersSlug, depth: 0, disableErrors: true, id: orderId, overrideAccess: true, req })) as null | OrderDoc
    const order = await readOrder()
    if (!order) {
      return doc
    }
    const update = (data: Record<string, unknown>) =>
      payload.update({ collection: ordersSlug, data, id: order.id, overrideAccess: true, req })

    if (payment.status === 'succeeded') {
      if (order.status === 'pending') {
        let claimed: boolean
        try {
          claimed = await claimUpdate(payload, { id: order.id, collection: ordersSlug, onlyIf: { status: 'pending' }, req, set: { status: 'pending' } })
        } catch (error) {
          if (!(error instanceof AtomicUpdateUnavailableError)) {
            throw error
          }
          claimed = true
        }
        if (claimed) {
          await update({ paymentId: String(payment.providerId), paymentMethod: payment.provider, paymentStatus: 'paid', status: 'processing' })
          return doc
        }
        const now = await readOrder()
        if (now?.status === 'cancelled') {
          await refundLatePayment(req, payment.id, now)
        }
        return doc
      }
      if (order.status === 'cancelled') {
        await refundLatePayment(req, payment.id, order)
        return doc
      }
      payload.logger.warn(
        `${PACKAGE_NAME}: payment ${payment.id} succeeded for order ${orderName(order)}, which is ${order.status} already; ` +
          'the payment is kept and not refunded. Refund it yourself if the order does not need it',
      )
      return doc
    }

    if ((payment.status === 'failed' || payment.status === 'canceled') && order.status === 'pending') {
      await update({ paymentStatus: 'failed', status: 'cancelled' })
    } else if (payment.status === 'refunded' && order.paymentStatus === 'paid') {
      await update({ paymentStatus: 'refunded', status: 'refunded' })
    } else if (payment.status === 'refunded' && order.status === 'cancelled' && order.paymentStatus !== 'refunded') {
      await update({ paymentStatus: 'refunded' })
    }
    return doc
  }

/**
 * The other half of the race between a payment and a cancel. On Postgres the cancel can wait for
 * the order row that the payment's request holds, and then write `cancelled` with the
 * `paymentStatus` it read before the payment arrived. An order that becomes `cancelled` while
 * its stored `paymentStatus` is not `paid`, but has a `succeeded` payment, was cancelled without
 * knowing about that payment, so the payment is refunded. A cancel of an order known to be paid
 * refunds nothing.
 */
const createRefundOnStaleCancel =
  (paymentsSlug: string): CollectionAfterChangeHook =>
  async ({ doc, operation, previousDoc, req }) => {
    const order = doc as OrderDoc
    if (operation !== 'update' || order.status !== 'cancelled' || (previousDoc as OrderDoc)?.status === 'cancelled') {
      return doc
    }
    if (order.paymentStatus === 'paid') {
      return doc
    }
    const { docs } = await req.payload.find({
      collection: paymentsSlug,
      depth: 0,
      limit: 100,
      overrideAccess: true,
      req,
      where: { and: [{ order: { equals: order.id } }, { status: { equals: 'succeeded' } }] },
    })
    for (const payment of docs) {
      await refundLatePayment(req, payment.id as DocumentId, order)
    }
    return doc
  }

/**
 * Refunds what is left of one payment, under the order's idempotency key. A key whose refund
 * failed before this call started is not reused: the next attempt gets a key of its own, so a
 * failed refund never blocks a new one.
 */
const refundPaymentOfOrder = async (payload: Payload, order: OrderDoc, paymentId: DocumentId) => {
  const started = Date.now()
  for (let attempt = 1; ; attempt += 1) {
    const result = await refund(payload, {
      description: `Refund for order ${orderName(order)}`,
      idempotencyKey: orderRefundKey(order.id, paymentId, attempt),
      paymentId,
      reason: 'requested_by_customer',
    })
    const failedBefore = result.status === 'failed' && Date.parse(result.createdAt) < started
    if (!failedBefore || attempt >= MAX_REFUND_ATTEMPTS) {
      return result
    }
  }
}

const json = (body: unknown, status = 200) => Response.json(body, { status })

/** Reads the order of the request's `:id`, or answers why there is none. */
const resolveOrder = async (req: PayloadRequest, ordersSlug: string, access: RefundAccess) => {
  const { payload } = req
  if (!req.user) {
    return { response: json({ error: 'You are not allowed to refund this order.' }, 403) }
  }
  const rawId = req.routeParams?.id
  const id = toDocumentId(payload, ordersSlug, typeof rawId === 'string' || typeof rawId === 'number' ? rawId : undefined)
  const order =
    id === undefined
      ? null
      : ((await payload
          .findByID({ collection: ordersSlug, depth: 0, disableErrors: true, id, overrideAccess: true })
          .catch(() => null)) as null | OrderDoc)
  if (!order) {
    return { response: json({ error: 'Order not found.' }, 404) }
  }
  if (!(await access({ order, req }))) {
    return { response: json({ error: 'You are not allowed to refund this order.' }, 403) }
  }
  return { order }
}

/**
 * `POST /api/<orders>/:id/refund`: refunds every paid payment of the order in full, each under its
 * own idempotency key. The payments then become `refunded`, which marks the order refunded and
 * releases its stock and coupon use (see `createSyncOrder`). Answers 403 when `access` refuses,
 * 404 for an unknown order, 409 when there is nothing to refund, and 400 when billing refuses a
 * refund. `GET` on the same path answers `{ allowed }` for the button.
 */
const createRefundEndpoints = (ordersSlug: string, paymentsSlug: string, access: RefundAccess): Endpoint[] => [
  {
    handler: async (req) => {
      const resolved = await resolveOrder(req, ordersSlug, access)
      return json({ allowed: 'order' in resolved })
    },
    method: 'get',
    path: '/:id/refund',
  },
  {
    handler: async (req) => {
      const resolved = await resolveOrder(req, ordersSlug, access)
      if (!('order' in resolved) || !resolved.order) {
        return resolved.response
      }
      const { order } = resolved
      const { payload } = req

      // Refunded payments are included so that a repeated request gets its refunds back.
      const { docs } = await payload.find({
        collection: paymentsSlug,
        depth: 0,
        limit: 100,
        overrideAccess: true,
        sort: 'createdAt',
        where: { and: [{ order: { equals: order.id } }, { status: { in: [...REFUNDABLE_PAYMENT_STATUSES, 'refunded'] } }] },
      })
      const payments = docs as Payment[]
      if (payments.length === 0) {
        return json({ error: 'This order has no paid payment.' }, 409)
      }

      const refunds: Array<Record<string, unknown>> = []
      const errors: string[] = []
      for (const payment of payments) {
        try {
          const result = await refundPaymentOfOrder(payload, order, payment.id)
          refunds.push({
            id: result.id,
            amount: result.amount,
            failureReason: result.failureReason ?? null,
            payment: payment.id,
            status: result.status,
          })
        } catch (error) {
          // A payment refunded in full some other way has nothing left for this order's refund.
          if (payment.status !== 'refunded') {
            errors.push(error instanceof Error ? error.message : 'Refund failed.')
          }
        }
      }
      const after = (await payload.findByID({ collection: ordersSlug, depth: 0, id: order.id, overrideAccess: true })) as OrderDoc
      const body = { order: { paymentStatus: after.paymentStatus, status: after.status }, refunds }
      if (errors.length > 0) {
        // A concurrent request holds the reservation of a refund; the button may be pressed again.
        const busy = errors.every((message) => /concurrent|in progress|already/i.test(message))
        return json({ ...body, error: errors.join(' ') }, busy ? 409 : 400)
      }
      if (refunds.length === 0) {
        return json({ ...body, error: 'This order has no paid payment left to refund.' }, 409)
      }
      return json(body)
    },
    method: 'post',
    path: '/:id/refund',
  },
]

const findCollection = (config: Config, slug: string): CollectionConfig | undefined =>
  (config.collections || []).find((collection) => collection.slug === slug)

/**
 * Connects @xtr-dev/payload-ecommerce to @xtr-dev/payload-billing. Add it to `plugins` after both
 * `payloadEcommerce` and `billingPlugin`:
 *
 * - billing's payments get an `order` relationship to the shop's orders;
 * - a payment for an order must be for the order's total;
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
    const isAdmin: IsAdmin = custom?.isAdmin ?? (() => false)
    const access: RefundAccess = options.access ?? (({ req }) => isAdmin({ req }))
    const refundsSlug = options.refundsCollection ?? 'refunds'
    if (!findCollection(config, refundsSlug)) {
      throw new Error(
        `${PACKAGE_NAME}: there is no "${refundsSlug}" collection. Add ecommerceBilling() to plugins after billingPlugin(), ` +
          "and pass `refundsCollection` when billing's refunds collection has another slug.",
      )
    }
    // Only shop admins and host code (the Local API with full access) may link a payment to an order.
    const adminOnly: FieldAccess = ({ req }) => isAdmin({ req })

    return {
      ...config,
      collections: (config.collections || []).map((collection) => {
        if (collection.slug === refundsSlug && enabled) {
          return {
            ...collection,
            access: {
              ...collection.access,
              create: createRefundCreateAccess(isAdmin, collection.access?.create, paymentsSlug),
              delete: restrictToUnlinked(isAdmin, collection.access?.delete, REFUND_WITHOUT_ORDER),
              update: restrictToUnlinked(isAdmin, collection.access?.update, REFUND_WITHOUT_ORDER),
            },
            hooks: {
              ...collection.hooks,
              // First, so that none of billing's own hooks acts on a refund that is refused.
              beforeChange: [createRefuseUntrustedRefund(paymentsSlug), ...(collection.hooks?.beforeChange || [])],
              beforeOperation: [...(collection.hooks?.beforeOperation || []), createMarkUntrustedWrites(isAdmin)],
            },
          }
        }
        if (collection.slug === paymentsSlug) {
          return {
            ...collection,
            access: enabled
              ? {
                  ...collection.access,
                  create: createPaymentCreateAccess(isAdmin, collection.access?.create),
                  delete: restrictToUnlinked(isAdmin, collection.access?.delete, PAYMENT_WITHOUT_ORDER),
                  update: restrictToUnlinked(isAdmin, collection.access?.update, PAYMENT_WITHOUT_ORDER),
                }
              : collection.access,
            fields: [
              ...collection.fields,
              {
                name: 'order',
                type: 'relationship',
                access: { create: adminOnly, update: adminOnly },
                admin: { description: 'The shop order this payment is for.', position: 'sidebar' },
                index: true,
                relationTo: ordersSlug,
              },
            ],
            hooks: enabled
              ? {
                  ...collection.hooks,
                  afterChange: [...(collection.hooks?.afterChange || []), createSyncOrder(ordersSlug)],
                  beforeChange: [
                    createRefuseAmountMismatch(ordersSlug),
                    ...(collection.hooks?.beforeChange || []),
                    refuseUntrustedStatusChange,
                  ],
                  beforeOperation: [...(collection.hooks?.beforeOperation || []), createMarkUntrustedWrites(isAdmin)],
                }
              : collection.hooks,
          }
        }
        if (collection.slug === ordersSlug) {
          return {
            ...collection,
            endpoints: enabled
              ? [...(collection.endpoints || []), ...createRefundEndpoints(ordersSlug, paymentsSlug, access)]
              : collection.endpoints,
            hooks: enabled
              ? { ...collection.hooks, afterChange: [...(collection.hooks?.afterChange || []), createRefundOnStaleCancel(paymentsSlug)] }
              : collection.hooks,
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
