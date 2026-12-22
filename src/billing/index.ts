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

import { randomUUID } from 'node:crypto'
import { APIError } from 'payload'

import { AtomicUpdateUnavailableError, claimUpdate, deferUntilCommitted } from '@xtr-dev/payload-tx'

import type { LedgerSource, OrderLedger, PaymentLedgerEntry } from '../lib/orderLedger.js'
import type { DocumentId } from '../lib/relationships.js'
import type { EcommerceCustomConfig } from '../lib/slugs.js'

import { toDocumentId } from '../lib/ids.js'
import {
  amountDueOf,
  getLedgerSource,
  LEDGER_SOURCE_KEY,
  ledgerAmount,
  OPEN_PAYMENT_STATUSES,
  PAID_PAYMENT_STATUSES,
  readLedgerFromPayments,
} from '../lib/orderLedger.js'
import { getRelationshipId } from '../lib/relationships.js'
import { ECOMMERCE_CUSTOM_KEY, getEcommerceSlugs } from '../lib/slugs.js'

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
  /**
   * Whether a payment that is still open (`pending` or `processing`) holds its amount, so that no
   * other payment of the same order may be created for it. Default: `false`.
   *
   * With `false`, only paid payments (net of refunds) lower what a new payment of the order may
   * be for. A customer who leaves a payment page open, or abandons it, can start a new payment for
   * the whole total. Payments of some providers, such as Stripe payment intents, never expire, so
   * without this a customer could be blocked from paying again. Two open payments can then both
   * succeed: the order's `amountDue` goes below 0, and the excess is yours to refund. Find such
   * orders with `amountDue` less than 0.
   *
   * With `true`, an open payment holds its amount until it succeeds, fails or is cancelled, and
   * the order's row is locked while a new payment is checked, so two checkouts can never pay more
   * than the total together. A customer can then only pay again after the open payment fails or
   * is cancelled.
   */
  reservePendingPayments?: boolean
}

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
 * Takes the row lock of an order inside the transaction of `req`, with a write that leaves its
 * values as they are, so that requests that read and then change what an order is owed run one
 * after the other on Postgres. MongoDB makes the second of two such requests fail with a write
 * conflict instead, which the caller (a provider redelivering its webhook) retries. On a
 * database without transactions it locks nothing. An adapter that `claimUpdate` does not know
 * is left unlocked.
 */
const lockOrder = async (req: PayloadRequest, ordersSlug: string, order: Record<string, unknown> & { id: DocumentId }) => {
  try {
    await claimUpdate(req.payload, {
      id: order.id,
      collection: ordersSlug,
      req,
      // `claimUpdate` also moves `updatedAt`. That makes it a real write on MongoDB, which skips
      // a write that changes no value and would then detect no conflict.
      set: { amountDue: typeof order.amountDue === 'number' ? order.amountDue : null },
    })
  } catch (error) {
    if (!(error instanceof AtomicUpdateUnavailableError)) {
      throw error
    }
  }
}

/**
 * Refuses a payment for an order whose `amount` is not a whole number of cents above 0, or is
 * more than the order has left to pay: its `total`, less what its paid payments brought in net
 * of refunds. With `reservePending` (the `reservePendingPayments` option), the amounts of the
 * order's other open (`pending` or `processing`) payments are subtracted as well, so two
 * checkouts that are open at the same time cannot pay more than the total together; the order's
 * row is then locked first (see `lockOrder`), so two payments created at the same moment are
 * checked one after the other. Without it, open payments hold nothing and no lock is taken: the
 * check reads only paid amounts, and two open payments that both succeed can overpay the order.
 * Checked when a payment is created with an `order`, and when an update changes its `order` or
 * its `amount`.
 *
 * It runs before billing's own hooks, so no payment is opened at the provider for an amount the
 * order does not ask for. A write with `SKIP_ORDER_SYNC` in its context is not checked, for a
 * correction by hand.
 */
const createCheckPaymentAmount =
  (ordersSlug: string, source: LedgerSource, reservePending: boolean): CollectionBeforeChangeHook =>
  async ({ context, data, operation, originalDoc, req }) => {
    if (context?.[SKIP_ORDER_SYNC]) {
      return data
    }
    const incoming = (data ?? {}) as { amount?: unknown; order?: unknown }
    const original = (operation === 'update' ? originalDoc : undefined) as
      | { amount?: unknown; id?: DocumentId; order?: unknown }
      | undefined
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
    if (!order) {
      return data
    }
    if (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0) {
      throw new APIError(
        `The payment amount (${String(amount)}) for order ${orderName(order)} has to be a whole number of cents above 0.`,
        400,
      )
    }
    if (reservePending) {
      await lockOrder(req, ordersSlug, order)
    }
    const ledger = await readLedgerFromPayments(req.payload, source, order.id, req)
    const otherOpen = reservePending
      ? ledger.payments
          .filter((payment) => OPEN_PAYMENT_STATUSES.includes(payment.status) && String(payment.id) !== String(original?.id))
          .reduce((sum, payment) => sum + payment.amount, 0)
      : 0
    const due = amountDueOf(order.total, ledger.amountPaid, ledger.amountRefunded)
    const available = due - otherOpen
    if (amount > available) {
      throw new APIError(
        `The payment amount (${String(amount)}) is more than order ${orderName(order)} has left to pay (${String(Math.max(available, 0))}): ` +
          `total ${String(order.total)}, paid ${String(ledger.amountPaid - ledger.amountRefunded)} net of refunds` +
          (reservePending ? `, ${String(otherOpen)} held by open payments` : '') +
          `. All amounts are in cents: pass the order total as it is, without multiplying it.`,
        400,
      )
    }
    return data
  }

/** How often `syncOrderLedger` reads the ledger again after another request changed it first. */
const MAX_LEDGER_ROUNDS = 5

interface SyncedLedger {
  ledger: OrderLedger
  /** The order as stored after the ledger was written, read through the adapter. */
  order: OrderDoc & { amountPaid?: unknown; amountRefunded?: unknown; paymentId?: unknown; total?: unknown }
}

/**
 * Writes the ledger of an order (`amountPaid`, `amountRefunded`, `amountDue`) from all of its
 * payments and refunds, and, for an order that is still `pending`, its `paymentStatus`:
 * `partially_paid` while something but not the whole total is paid, `pending` while nothing
 * is. Reaching the total is left to `markOrderPaid`, and refunds to `applyRefundToOrder`.
 *
 * The amounts are summed from every payment rather than added to, so the result is the same
 * however often a webhook is delivered. The write is conditional on the amounts it read
 * (`claimUpdate`): when another request wrote the order in between, for example the webhook of
 * a second payment, the write changes nothing and the ledger is summed again. The ledger is
 * written without the order's hooks. Returns `null` for an order that does not exist.
 */
const syncOrderLedger = async (
  req: PayloadRequest,
  ordersSlug: string,
  source: LedgerSource,
  orderId: DocumentId,
): Promise<null | SyncedLedger> => {
  const { payload } = req
  for (let round = 0; round < MAX_LEDGER_ROUNDS; round += 1) {
    const stored = await payload.db.findOne<SyncedLedger['order']>({ collection: ordersSlug, req, where: { id: { equals: orderId } } })
    if (!stored) {
      return null
    }
    const ledger = await readLedgerFromPayments(payload, source, stored.id, req)
    const total = ledgerAmount(stored.total)
    const net = ledger.amountPaid - ledger.amountRefunded
    const set: Record<string, number | string> = {
      amountDue: amountDueOf(total, ledger.amountPaid, ledger.amountRefunded),
      amountPaid: ledger.amountPaid,
      amountRefunded: ledger.amountRefunded,
    }
    if (stored.status === 'pending' && (stored.paymentStatus === 'pending' || stored.paymentStatus === 'partially_paid')) {
      if (net > 0 && net < total) {
        set.paymentStatus = 'partially_paid'
      } else if (net <= 0 && ledger.amountRefunded === 0) {
        set.paymentStatus = 'pending'
      }
    }
    if (Object.entries(set).every(([field, value]) => (stored as Record<string, unknown>)[field] === value)) {
      return { ledger, order: stored }
    }
    let written: boolean
    try {
      written = await claimUpdate(payload, {
        id: stored.id,
        collection: ordersSlug,
        onlyIf: {
          amountPaid: typeof stored.amountPaid === 'number' ? stored.amountPaid : null,
          amountRefunded: typeof stored.amountRefunded === 'number' ? stored.amountRefunded : null,
          paymentStatus: stored.paymentStatus ?? null,
        },
        req,
        set,
      })
    } catch (error) {
      if (!(error instanceof AtomicUpdateUnavailableError)) {
        throw error
      }
      // The whole stored order: the SQLite adapter of Payload 3.37 cannot write some fields of a row.
      const { id: _id, ...whole } = stored
      await payload.db.updateOne({ collection: ordersSlug, data: { ...whole, ...set }, req, where: { id: { equals: stored.id } } })
      written = true
    }
    if (written) {
      return { ledger, order: { ...stored, ...set } }
    }
  }
  payload.logger.error(
    `${PACKAGE_NAME}: the ledger of order ${String(orderId)} kept changing while it was written; it is written again at the next payment or refund change`,
  )
  return null
}

/**
 * Marks a `pending` order whose payments reached its total `processing` and `paid`, with the
 * provider and the provider's payment id of `payment`. The order is claimed first with one
 * conditional statement (still `pending`, and `paymentId` as read), which puts a token in
 * `paymentId`. Of two requests that both see the total reached, only the one whose claim
 * succeeds updates the order, so the order's hooks see the change to paid once. On Postgres the
 * claim also holds the order's row until this request commits. A cancel that committed in
 * between makes the claim fail, and a succeeded payment is then refunded as a late payment.
 */
const markOrderPaid = async (
  req: PayloadRequest,
  ordersSlug: string,
  order: SyncedLedger['order'],
  payment: PaymentLedgerEntry | (Payment & { order?: unknown }),
  refundIfCancelled: boolean,
) => {
  const { payload } = req
  let claimed: boolean
  try {
    claimed = await claimUpdate(payload, {
      id: order.id,
      collection: ordersSlug,
      onlyIf: { paymentId: typeof order.paymentId === 'string' ? order.paymentId : null, status: 'pending' },
      req,
      set: { paymentId: `claimed-${randomUUID()}` },
    })
  } catch (error) {
    if (!(error instanceof AtomicUpdateUnavailableError)) {
      throw error
    }
    claimed = true
  }
  if (claimed) {
    await payload.update({
      collection: ordersSlug,
      data: { paymentId: String(payment.providerId), paymentMethod: payment.provider, paymentStatus: 'paid', status: 'processing' },
      id: order.id,
      overrideAccess: true,
      req,
    })
    return
  }
  const now = (await payload.findByID({ collection: ordersSlug, depth: 0, disableErrors: true, id: order.id, overrideAccess: true, req })) as null | OrderDoc
  if (refundIfCancelled && now?.status === 'cancelled') {
    await refundLatePayment(req, payment.id, now)
  }
}

/**
 * Applies a refund of everything paid to the order: an order that was paid or partly paid
 * becomes `refunded` (`status` and `paymentStatus`), and gives back its stock and coupon use. A
 * cancelled order that was not paid in full (a late payment, or a part payment of an order
 * that was cancelled) gets `paymentStatus: refunded` and stays `cancelled`. A partial refund
 * changes neither: the order keeps its status and shows the refund in `amountRefunded`.
 */
const applyRefundToOrder = async (req: PayloadRequest, ordersSlug: string, { ledger, order }: SyncedLedger) => {
  if (ledger.amountRefunded === 0 || ledger.amountPaid - ledger.amountRefunded > 0) {
    return
  }
  const update = (data: Record<string, unknown>) =>
    req.payload.update({ collection: ordersSlug, data, id: order.id, overrideAccess: true, req })
  if (order.paymentStatus === 'paid' && order.status !== 'refunded') {
    await update({ paymentStatus: 'refunded', status: 'refunded' })
  } else if (order.paymentStatus === 'partially_paid' && order.status === 'pending') {
    await update({ paymentStatus: 'refunded', status: 'refunded' })
  } else if (order.status === 'cancelled' && order.paymentStatus !== 'refunded') {
    await update({ paymentStatus: 'refunded' })
  }
}

/**
 * Applies a payment's status change to the order in its `order` field, inside the request that
 * changed the payment (provider webhook, test provider callback, refund), so the order update
 * shares its transaction. First the order's ledger is written from all its payments (see
 * `syncOrderLedger`). Then, by what the ledger and the order say:
 *
 * - paid net of refunds reaches the total of a `pending` order: `processing` and `paid` (see
 *   `markOrderPaid`), once, also when several payments paid the order;
 * - `succeeded` for a `cancelled` order: the payment is refunded;
 * - `failed` or `canceled` for a `pending` order that has nothing paid and no other open payment:
 *   `cancelled` and `failed`. An order with a part paid stays `pending` and can be paid in full
 *   with another payment;
 * - everything paid is refunded: see `applyRefundToOrder`.
 *
 * Stock and coupon use follow the order's `status`, through the orders collection's own hooks.
 *
 * Ignored: changes made by untrusted API callers. The `order` field itself is the link: only shop
 * admins and code with full access can set it, so no other link (an invoice, metadata) is consulted.
 */
const createSyncOrder =
  (ordersSlug: string, source: LedgerSource): CollectionAfterChangeHook =>
  async ({ context, doc, operation, previousDoc, req }) => {
    if (context?.[SKIP_ORDER_SYNC]) {
      return doc
    }
    const payment = doc as Payment & { order?: unknown }
    const previous = operation === 'create' ? undefined : (previousDoc as (Payment & { order?: unknown }) | undefined)
    const before = operation === 'create' ? null : previous?.status
    const orderId = getRelationshipId(payment.order)
    const previousOrderId = getRelationshipId(previous?.order)
    // A payment moved to another order, or whose amount was corrected, changes the ledger of
    // the orders it left and joined even when its status stays the same.
    const orderMoved = operation === 'update' && String(previousOrderId) !== String(orderId)
    const amountChanged = operation === 'update' && previous?.amount !== payment.amount
    if (before === payment.status && !orderMoved && !amountChanged) {
      return doc
    }
    const { payload } = req
    if (req.context[UNTRUSTED_PAYMENT_WRITE]) {
      if (orderId !== undefined || previousOrderId !== undefined) {
        payload.logger.warn(
          `${PACKAGE_NAME}: payment ${payment.id} became ${payment.status} through a user who is not a shop admin; its order is left as it is`,
        )
      }
      return doc
    }
    if (orderMoved && previousOrderId !== undefined) {
      const left = await syncOrderLedger(req, ordersSlug, source, previousOrderId)
      if (left) {
        await applyRefundToOrder(req, ordersSlug, left)
      }
    }
    if (orderId === undefined) {
      return doc
    }

    const synced = await syncOrderLedger(req, ordersSlug, source, orderId)
    if (!synced) {
      return doc
    }
    const { ledger, order } = synced
    const net = ledger.amountPaid - ledger.amountRefunded

    if (payment.status === 'succeeded') {
      if (order.status === 'cancelled') {
        await refundLatePayment(req, payment.id, order)
        return doc
      }
      if (order.status === 'pending') {
        if (net >= ledgerAmount(order.total)) {
          await markOrderPaid(req, ordersSlug, order, payment, true)
        }
        return doc
      }
      if (net > ledgerAmount(order.total)) {
        payload.logger.warn(
          `${PACKAGE_NAME}: payment ${payment.id} succeeded for order ${orderName(order)}, which is ${order.status} already, ` +
            `and the order is now paid ${net - ledgerAmount(order.total)} cents more than its total; ` +
            'the payment is kept and not refunded. Refund it yourself if the order does not need it',
        )
      }
      return doc
    }

    if (payment.status === 'failed' || payment.status === 'canceled') {
      if (order.status === 'pending' && ledger.amountPaid === 0 && ledger.open === 0) {
        await payload.update({ collection: ordersSlug, data: { paymentStatus: 'failed', status: 'cancelled' }, id: order.id, overrideAccess: true, req })
      }
      return doc
    }

    await applyRefundToOrder(req, ordersSlug, synced)
    return doc
  }

/**
 * Writes the ledger of the order of a refund's payment when the refund becomes `succeeded` or
 * stops being it, and applies a refund of everything paid to the order. A second partial refund
 * leaves the payment `partially_refunded`, so no payment status changes and only this hook sees
 * it. Runs after billing's own hook, which sets the payment's status in the same request.
 */
const createSyncLedgerOnRefund =
  (ordersSlug: string, source: LedgerSource): CollectionAfterChangeHook =>
  async ({ doc, operation, previousDoc, req }) => {
    const refund = doc as { payment?: unknown; status?: string }
    const before = operation === 'create' ? null : (previousDoc as { status?: string } | undefined)?.status ?? null
    if (before === refund.status || (refund.status !== 'succeeded' && before !== 'succeeded')) {
      return doc
    }
    const paymentId = getRelationshipId(refund.payment)
    if (paymentId === undefined || req.context[UNTRUSTED_PAYMENT_WRITE]) {
      return doc
    }
    const payment = (await req.payload.findByID({
      collection: source.payments,
      depth: 0,
      disableErrors: true,
      id: paymentId,
      overrideAccess: true,
      req,
    })) as null | { order?: unknown }
    const orderId = getRelationshipId(payment?.order)
    if (orderId === undefined) {
      return doc
    }
    const synced = await syncOrderLedger(req, ordersSlug, source, orderId)
    if (synced) {
      await applyRefundToOrder(req, ordersSlug, synced)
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
 * Refunds one payment of an order, under the key `keyOf(1)`: what is left of it, or `amount`. A
 * key whose refund failed before this call started is not reused: the next attempt gets a key of
 * its own (`keyOf(2)` and so on), so a failed refund never blocks a new one.
 */
const refundPaymentOfOrder = async (
  payload: Payload,
  order: OrderDoc,
  paymentId: DocumentId,
  { amount, keyOf }: { amount?: number; keyOf: (attempt: number) => string },
) => {
  const started = Date.now()
  for (let attempt = 1; ; attempt += 1) {
    const result = await refund(payload, {
      amount,
      description: amount === undefined ? `Refund for order ${orderName(order)}` : `Partial refund for order ${orderName(order)}`,
      idempotencyKey: keyOf(attempt),
      paymentId,
      reason: 'requested_by_customer',
    })
    const failedBefore = result.status === 'failed' && Date.parse(result.createdAt) < started
    if (!failedBefore || attempt >= MAX_REFUND_ATTEMPTS) {
      return result
    }
  }
}

export interface RefundOrderArgs {
  /**
   * Cents to refund, a whole number above 0 and at most what the order paid net of refunds.
   * Omit it to refund everything that is left.
   */
  amount?: number
  /**
   * With `amount`: makes the call safe to repeat. A second call with the same key and amount
   * returns the refunds of the first and refunds only what the first left out because it
   * stopped. A refund under the key that failed stays failed; a new key tries again. Without
   * it, the key is derived from the amount and from what each payment had refunded when the
   * call started, so a double click returns the same refunds, the same call made again after
   * the first one finished refunds again, and a failed refund is tried again under a new key.
   */
  idempotencyKey?: string
  orderId: DocumentId
}

/** One refund that `refundOrder` made or found. */
export interface OrderRefund {
  amount: number
  failureReason: null | string
  id: DocumentId
  payment: DocumentId
  status: string
}

export interface RefundOrderResult {
  /** Why the refund stopped or did not start. Absent when everything asked for was refunded. */
  error?: string
  /** The order after the refunds, as far as the provider has settled them. */
  order?: {
    amountDue?: number
    amountPaid?: number
    amountRefunded?: number
    paymentStatus?: string
    status?: string
  }
  refunds: OrderRefund[]
  /**
   * 200 when everything was refunded or handed to the provider, 400 for an invalid amount or a
   * refund that billing refused or that failed, 404 for an unknown order, 409 when there is
   * nothing to refund or another refund of a payment is in progress.
   */
  status: 200 | 400 | 404 | 409
}

const describeRefundError = (error: unknown) => (error instanceof Error ? error.message : 'Refund failed.')

/** Whether billing refused a refund because another refund of the payment holds its reservation. */
const isBusy = (message: string) => /concurrent|in progress|already/i.test(message)

/**
 * Refunds an order through billing's `refundPayment`: everything paid net of refunds, or
 * `amount` cents of it. The order's paid payments are refunded newest first, each for what is
 * left of it, until the amount is covered.
 *
 * It stops at the first payment that billing refuses (a Stripe payment, which billing cannot
 * refund, or one whose provider cannot be reached) or whose refund fails, and reports in
 * `error` how much of the amount was refunded and which payment stopped it. What was refunded
 * stays refunded. The order's ledger counts only refunds that succeeded, so it stays correct.
 *
 * Without `amount`, each payment is refunded under the key `order-<order id>-payment-<payment
 * id>`, so calling it again returns the same refunds. A refund of everything makes the order
 * `refunded` and gives back its stock and coupon use. A partial refund leaves the order's
 * status as it is and shows in `amountRefunded`.
 *
 * Throws when the `./billing` entry is not in the Payload config.
 */
export const refundOrder = async (payload: Payload, { amount, idempotencyKey, orderId }: RefundOrderArgs): Promise<RefundOrderResult> => {
  const source = getLedgerSource(payload)
  if (!source) {
    throw new Error(`${PACKAGE_NAME}: refundOrder needs ecommerceBilling() in the plugins of the Payload config.`)
  }
  const ordersSlug = getEcommerceSlugs(payload).orders
  const order = (await payload.findByID({ collection: ordersSlug, depth: 0, disableErrors: true, id: orderId, overrideAccess: true })) as null | OrderDoc
  if (!order) {
    return { error: 'Order not found.', refunds: [], status: 404 }
  }
  if (amount !== undefined && (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0)) {
    return { error: `The amount to refund (${String(amount)}) has to be a whole number of cents above 0.`, refunds: [], status: 400 }
  }

  const ledger = await readLedgerFromPayments(payload, source, order.id)
  // Newest first. Refunded payments are included so that a repeated refund of everything gets
  // its refunds back under the same keys.
  const paid = ledger.payments.filter((payment) => PAID_PAYMENT_STATUSES.includes(payment.status)).reverse()
  if (paid.length === 0) {
    return { error: 'This order has no paid payment.', refunds: [], status: 409 }
  }
  const net = ledger.amountPaid - ledger.amountRefunded
  // The refunds an earlier call with the same `idempotencyKey` made, by payment. A repeated call
  // returns them and refunds only what the earlier call left out.
  const earlier = new Map<string, { amount: number; status: string }>()
  if (amount !== undefined && idempotencyKey) {
    const { docs } = await payload.find({
      collection: source.refunds,
      depth: 0,
      overrideAccess: true,
      pagination: false,
      where: { idempotencyKey: { in: paid.map((payment) => `${idempotencyKey}-payment-${payment.id}`) } },
    })
    for (const found of docs as unknown as Array<{ amount: number; payment: unknown; status: string }>) {
      earlier.set(String(getRelationshipId(found.payment)), found)
    }
  }
  // What those refunds already took off `net`: the ledger counts succeeded refunds only.
  const earlierSucceeded = [...earlier.values()].reduce((sum, found) => (found.status === 'succeeded' ? sum + found.amount : sum), 0)
  if (amount !== undefined && amount > net + earlierSucceeded) {
    return {
      error: `The amount to refund (${String(amount)}) is more than order ${orderName(order)} has left to refund (${String(Math.max(net, 0))}).`,
      refunds: [],
      status: 400,
    }
  }
  const requested = amount ?? net

  const refunds: OrderRefund[] = []
  let error: string | undefined
  let left = requested
  for (const payment of paid) {
    const remaining = payment.amount - payment.refunded
    const previous = earlier.get(String(payment.id))
    if (amount !== undefined && !previous && (left <= 0 || remaining <= 0)) {
      continue
    }
    // An earlier call with the same key refunded this payment: billing returns that refund for
    // the same key and amount, and it counts towards this call's amount.
    const take = previous ? previous.amount : Math.min(remaining, left)
    try {
      const result =
        amount === undefined
          ? await refundPaymentOfOrder(payload, order, payment.id, { keyOf: (attempt) => orderRefundKey(order.id, payment.id, attempt) })
          : idempotencyKey
            ? await refund(payload, {
                amount: take,
                description: `Partial refund for order ${orderName(order)}`,
                idempotencyKey: `${idempotencyKey}-payment-${payment.id}`,
                paymentId: payment.id,
                reason: 'requested_by_customer',
              })
            : await refundPaymentOfOrder(payload, order, payment.id, {
                amount: take,
                keyOf: (attempt) =>
                  `order-${order.id}-payment-${payment.id}-from-${payment.refunded}-of-${requested}${attempt === 1 ? '' : `-attempt-${attempt}`}`,
              })
      refunds.push({
        id: result.id,
        amount: result.amount,
        failureReason: result.failureReason ?? null,
        payment: payment.id,
        status: result.status,
      })
      if (result.status === 'failed') {
        error = `The refund of payment ${String(payment.id)} failed: ${result.failureReason ?? 'no reason given'}.`
        break
      }
      left -= previous || remaining > 0 ? take : 0
    } catch (caught) {
      // A payment refunded in full some other way has nothing left for this order's refund.
      if (payment.status === 'refunded' || remaining <= 0) {
        continue
      }
      const message = describeRefundError(caught)
      error = isBusy(message)
        ? message
        : `Payment ${String(payment.id)} (${payment.provider ?? 'unknown provider'}) could not be refunded through billing: ${message}`
      break
    }
  }
  if (error) {
    const refunded = requested - left
    error = `${/[.!?]$/.test(error) ? error : `${error}.`} ${String(refunded)} of ${String(requested)} cents were refunded; ${String(left)} cents were not. Refund the rest with the provider, or try again.`
  }

  const after = (await payload.findByID({ collection: ordersSlug, depth: 0, id: order.id, overrideAccess: true })) as OrderDoc & {
    amountDue?: number
    amountPaid?: number
    amountRefunded?: number
  }
  const result = {
    order: {
      amountDue: after.amountDue,
      amountPaid: after.amountPaid,
      amountRefunded: after.amountRefunded,
      paymentStatus: after.paymentStatus,
      status: after.status,
    },
    refunds,
  }
  if (error) {
    return { ...result, error, status: isBusy(error) ? 409 : 400 }
  }
  if (refunds.length === 0) {
    return { ...result, error: 'This order has no paid payment left to refund.', status: 409 }
  }
  return { ...result, status: 200 }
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

/** The JSON body of a request, or an empty object when it has none or it is not JSON. */
const readBody = async (req: PayloadRequest): Promise<Record<string, unknown>> => {
  try {
    const body = typeof req.json === 'function' ? await req.json() : undefined
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/**
 * `POST /api/<orders>/:id/refund`: refunds the order with `refundOrder`. The JSON body may give
 * `amount` (cents) and `idempotencyKey`; without a body everything left is refunded. Answers 403
 * when `access` refuses, and otherwise the status of `refundOrder`. `GET` on the same path
 * answers `{ allowed }` for the button.
 */
const createRefundEndpoints = (ordersSlug: string, access: RefundAccess): Endpoint[] => [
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
      const body = await readBody(req)
      const { status, ...result } = await refundOrder(req.payload, {
        amount: body.amount === undefined || body.amount === null ? undefined : (body.amount as number),
        idempotencyKey: typeof body.idempotencyKey === 'string' && body.idempotencyKey !== '' ? body.idempotencyKey : undefined,
        orderId: resolved.order.id,
      })
      return json(result, status)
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
 * - a payment for an order may be for at most what the order has left to pay (see
 *   `reservePendingPayments` for whether open payments count);
 * - a payment's status changes and its refunds keep the order's `amountPaid`, `amountRefunded`
 *   and `amountDue`, and drive its status (partially paid, paid, failed and cancelled, refunded);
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
    const source: LedgerSource = { payments: paymentsSlug, refunds: refundsSlug }

    return {
      ...config,
      // Tells the orders collection and `backfillOrderLedger` to read the ledger from billing's
      // payments. Left out when the entry is disabled: its hooks do not keep the ledger then.
      custom: enabled
        ? { ...config.custom, [ECOMMERCE_CUSTOM_KEY]: { ...config.custom?.[ECOMMERCE_CUSTOM_KEY], [LEDGER_SOURCE_KEY]: source } }
        : config.custom,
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
              // Last, after billing's own hook has set the refunded payment's status.
              afterChange: [...(collection.hooks?.afterChange || []), createSyncLedgerOnRefund(ordersSlug, source)],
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
                  afterChange: [...(collection.hooks?.afterChange || []), createSyncOrder(ordersSlug, source)],
                  beforeChange: [
                    createCheckPaymentAmount(ordersSlug, source, options.reservePendingPayments === true),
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
              ? [...(collection.endpoints || []), ...createRefundEndpoints(ordersSlug, access)]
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
