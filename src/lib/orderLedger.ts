import type { CollectionBeforeChangeHook, CollectionBeforeOperationHook, Payload, PayloadRequest } from 'payload'

import { commitTransaction, createLocalReq, initTransaction, killTransaction } from 'payload'

import type { DocumentId } from './relationships.js'

import { ECOMMERCE_CUSTOM_KEY, getEcommerceSlugs } from './slugs.js'

/**
 * The order fields that hold what was paid for an order and what was given back, in integer
 * cents. Only the plugin writes them: a write through REST, GraphQL or the admin panel drops
 * them (see `dropLedgerFromApiWrites`).
 */
const ORDER_LEDGER_FIELDS = ['amountPaid', 'amountRefunded', 'amountDue'] as const

/**
 * Where the `./billing` entry records the collections it reads the ledger from. When it is
 * set, the ledger of an order is the sum of its billing payments and refunds. When it is not,
 * the ledger follows the order's `paymentStatus` (see `deriveLedgerFromPaymentStatus`).
 */
export interface LedgerSource {
  payments: string
  refunds: string
}

/** The key in the `payload-ecommerce` entry of `config.custom` that holds the `LedgerSource`. */
export const LEDGER_SOURCE_KEY = 'ledgerSource'

export const getLedgerSource = (payload: Payload): LedgerSource | undefined =>
  (payload.config?.custom?.[ECOMMERCE_CUSTOM_KEY] as Record<string, unknown> | undefined)?.[LEDGER_SOURCE_KEY] as
    | LedgerSource
    | undefined

/** A number stored in a ledger field, with an empty or missing value read as 0. */
export const ledgerAmount = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

/**
 * What is still to be paid for an order: `total − amountPaid + amountRefunded`. Negative when
 * more was paid than the total. A refunded order owes its total again by this sum; its
 * `paymentStatus` says that the money went back.
 */
export const amountDueOf = (total: unknown, amountPaid: unknown, amountRefunded: unknown): number =>
  ledgerAmount(total) - ledgerAmount(amountPaid) + ledgerAmount(amountRefunded)

/** Payment statuses of billing for money that reached the shop, refunded since or not. */
export const PAID_PAYMENT_STATUSES = ['succeeded', 'partially_refunded', 'refunded']

/** Payment statuses of billing for a checkout that can still be paid. */
export const OPEN_PAYMENT_STATUSES = ['pending', 'processing']

export interface PaymentLedgerEntry {
  amount: number
  createdAt?: string
  id: DocumentId
  provider?: string
  providerId?: unknown
  /** What was refunded of this payment, in cents, never more than `amount`. */
  refunded: number
  status: string
}

export interface OrderLedger {
  /** Sum of the payments whose money arrived. */
  amountPaid: number
  /** Sum of what was refunded of those payments. */
  amountRefunded: number
  /** Sum of the payments that are still open (`pending` or `processing`). */
  open: number
  /** The order's payments that are open or paid, oldest first. */
  payments: PaymentLedgerEntry[]
}

/**
 * Reads the ledger of one order from billing's payments and refunds. A payment counts as paid
 * when its money arrived (`succeeded`, `partially_refunded`, `refunded`). What was refunded of
 * it is the sum of its `succeeded` refunds. A payment that is `refunded` counts as refunded in
 * full also without refund documents, as after a refund in Stripe's dashboard. A partial refund
 * made outside billing creates no refund document and is not counted until one is recorded.
 */
export const readLedgerFromPayments = async (
  payload: Payload,
  source: LedgerSource,
  orderId: DocumentId,
  req?: Partial<PayloadRequest>,
): Promise<OrderLedger> => {
  const { docs } = await payload.find({
    collection: source.payments,
    depth: 0,
    overrideAccess: true,
    pagination: false,
    req,
    sort: 'createdAt',
    where: { and: [{ order: { equals: orderId } }, { status: { in: [...PAID_PAYMENT_STATUSES, ...OPEN_PAYMENT_STATUSES] } }] },
  })
  const payments = docs as Array<Record<string, unknown> & { amount?: unknown; id: DocumentId; status: string }>
  const paidIds = payments.filter((payment) => PAID_PAYMENT_STATUSES.includes(payment.status)).map((payment) => payment.id)
  const refundedById = new Map<string, number>()
  if (paidIds.length > 0) {
    const { docs: refunds } = await payload.find({
      collection: source.refunds,
      depth: 0,
      overrideAccess: true,
      pagination: false,
      req,
      where: { and: [{ payment: { in: paidIds } }, { status: { equals: 'succeeded' } }] },
    })
    for (const refund of refunds as Array<{ amount?: unknown; payment?: unknown }>) {
      const paymentId = typeof refund.payment === 'object' && refund.payment ? (refund.payment as { id: unknown }).id : refund.payment
      refundedById.set(String(paymentId), (refundedById.get(String(paymentId)) ?? 0) + ledgerAmount(refund.amount))
    }
  }

  const ledger: OrderLedger = { amountPaid: 0, amountRefunded: 0, open: 0, payments: [] }
  for (const payment of payments) {
    const amount = ledgerAmount(payment.amount)
    if (OPEN_PAYMENT_STATUSES.includes(payment.status)) {
      ledger.open += amount
      ledger.payments.push({ amount, id: payment.id, refunded: 0, status: payment.status })
      continue
    }
    const recorded = refundedById.get(String(payment.id)) ?? 0
    const refunded = Math.min(amount, payment.status === 'refunded' ? Math.max(recorded, amount) : recorded)
    ledger.amountPaid += amount
    ledger.amountRefunded += refunded
    ledger.payments.push({
      amount,
      createdAt: payment.createdAt as string | undefined,
      id: payment.id,
      provider: payment.provider as string | undefined,
      providerId: payment.providerId,
      refunded,
      status: payment.status,
    })
  }
  return ledger
}

/**
 * The ledger of an order whose payments the plugin does not see (a host without the
 * `./billing` entry), from its `paymentStatus`: `paid` is the total paid, `refunded` is the
 * total paid and refunded, and `pending` and `failed` are nothing paid. `partially_paid`
 * keeps the stored amounts: only the host's code knows how much arrived, and it writes the
 * amounts with the Local API. Returns `undefined` when the amounts stay as they are.
 */
const deriveLedgerFromPaymentStatus = (
  paymentStatus: unknown,
  total: unknown,
): undefined | { amountPaid: number; amountRefunded: number } => {
  switch (paymentStatus) {
    case 'failed':
    case 'pending':
      return { amountPaid: 0, amountRefunded: 0 }
    case 'paid':
      return { amountPaid: ledgerAmount(total), amountRefunded: 0 }
    case 'refunded':
      return { amountPaid: ledgerAmount(total), amountRefunded: ledgerAmount(total) }
    default:
      return undefined
  }
}

/**
 * Drops the ledger fields from the data of every write without full access: REST, GraphQL, the
 * admin panel and the Local API with `overrideAccess: false`. Done here and not with field
 * access, because field access would also drop the values that `setOrderLedger` puts in the
 * data of such a write, for example when an admin marks an order paid in the admin panel.
 */
export const dropLedgerFromApiWrites: CollectionBeforeOperationHook = ({ args, operation }) => {
  const writes = operation === 'create' || operation === 'update' || operation === 'updateByID'
  const { data, overrideAccess } = args as { data?: Record<string, unknown>; overrideAccess?: boolean }
  if (writes && overrideAccess !== true && data && typeof data === 'object') {
    for (const field of ORDER_LEDGER_FIELDS) {
      delete data[field]
    }
  }
  return args
}

/**
 * Keeps the ledger fields of an order consistent on every save. `amountDue` is always
 * computed from `total`, `amountPaid` and `amountRefunded`, so a change of the total shows in
 * it. On a host without the `./billing` entry, `amountPaid` and `amountRefunded` follow
 * `paymentStatus` (see `deriveLedgerFromPaymentStatus`) when the write changes it, and when
 * the order has nothing recorded yet, as after a `claimUpdate` that ran no hooks or on an order
 * stored before the ledger existed. A write that gives the amounts itself keeps them. With the
 * entry, the amounts are left to it.
 */
export const setOrderLedger: CollectionBeforeChangeHook = ({ data, operation, originalDoc, req }) => {
  const stored = (operation === 'update' ? originalDoc : undefined) as Record<string, unknown> | undefined
  const value = (field: string) => (field in data ? data[field] : stored?.[field])
  const paymentStatusChanged = operation === 'create' || (data.paymentStatus !== undefined && data.paymentStatus !== stored?.paymentStatus)
  const nothingRecorded = ledgerAmount(stored?.amountPaid) === 0 && ledgerAmount(stored?.amountRefunded) === 0
  // Payload passes the stored values (on create the defaults, 0) of fields a write leaves out
  // in `data` as well, so a write sets the amounts only when it gives other values.
  const amountsGiven = ['amountPaid', 'amountRefunded'].some(
    (field) => data[field] !== undefined && data[field] !== (stored ? stored[field] : 0),
  )
  if (!getLedgerSource(req.payload) && (paymentStatusChanged || nothingRecorded) && !amountsGiven) {
    const derived = deriveLedgerFromPaymentStatus(value('paymentStatus') ?? 'pending', value('total'))
    if (derived) {
      Object.assign(data, derived)
    }
  }
  data.amountPaid = ledgerAmount(value('amountPaid'))
  data.amountRefunded = ledgerAmount(value('amountRefunded'))
  data.amountDue = amountDueOf(value('total'), data.amountPaid, data.amountRefunded)
  return data
}

export interface BackfillOrderLedgerOptions {
  /** Orders read per query. Default: 100. */
  batchSize?: number
  /**
   * The request of a Payload migration (`up({ payload, req })`), so the backfill runs in the
   * migration's transaction. Without it the function opens a transaction of its own.
   */
  req?: Partial<PayloadRequest>
}

export interface BackfillOrderLedgerResult {
  /** Orders read. */
  checked: number
  /** Orders whose ledger was written. */
  updated: number
}

/**
 * Fills `amountPaid`, `amountRefunded` and `amountDue` of every stored order. With the
 * `./billing` entry the amounts are read from the order's billing payments and refunds, as
 * the entry computes them after a payment changes. Without it they follow `paymentStatus`:
 * a `paid` order paid its total, a `refunded` one paid it and got it back, `pending` and
 * `failed` ones paid nothing, and a `partially_paid` order keeps what is stored.
 *
 * Run it once after the migration that adds the fields, and after `convertMoneyToCents` when
 * that runs too, because it reads the orders' totals. It writes only orders whose stored
 * amounts differ, through the database adapter (no hooks, no validation, `updatedAt` stays),
 * so a second run writes nothing and it is safe to repeat.
 */
export const backfillOrderLedger = async (
  payload: Payload,
  { batchSize = 100, req: callerReq }: BackfillOrderLedgerOptions = {},
): Promise<BackfillOrderLedgerResult> => {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error(`backfillOrderLedger: batchSize ${String(batchSize)} is not a whole number of at least 1`)
  }
  const collection = getEcommerceSlugs(payload).orders
  const source = getLedgerSource(payload)
  const req: Partial<PayloadRequest> = callerReq ?? (await createLocalReq({}, payload))
  const ownTransaction = !callerReq && (await initTransaction(req as PayloadRequest))

  try {
    let checked = 0
    let updated = 0
    let lastId: DocumentId | undefined
    for (;;) {
      const { docs } = await payload.db.find<Record<string, unknown>>({
        collection,
        limit: batchSize,
        pagination: false,
        req,
        sort: 'id',
        where: lastId === undefined ? {} : { id: { greater_than: lastId } },
      })
      for (const order of docs) {
        checked += 1
        const id = order.id as DocumentId
        let paid: number
        let refunded: number
        if (source) {
          const ledger = await readLedgerFromPayments(payload, source, id, req)
          paid = ledger.amountPaid
          refunded = ledger.amountRefunded
        } else {
          const derived = deriveLedgerFromPaymentStatus(order.paymentStatus, order.total)
          paid = derived ? derived.amountPaid : ledgerAmount(order.amountPaid)
          refunded = derived ? derived.amountRefunded : ledgerAmount(order.amountRefunded)
        }
        const next = { amountDue: amountDueOf(order.total, paid, refunded), amountPaid: paid, amountRefunded: refunded }
        if (next.amountPaid === order.amountPaid && next.amountRefunded === order.amountRefunded && next.amountDue === order.amountDue) {
          continue
        }
        // The whole stored order with the three amounts replaced, as `convertMoneyToCents` writes
        // it: the SQLite adapter of Payload 3.37 cannot write some fields of a row. `updatedAt`
        // keeps its stored value.
        const { id: _id, ...stored } = order
        await payload.db.updateOne({ collection, data: { ...stored, ...next }, req, where: { id: { equals: id } } })
        updated += 1
      }
      if (docs.length < batchSize) {
        break
      }
      lastId = docs[docs.length - 1].id as DocumentId
    }
    if (ownTransaction) {
      await commitTransaction(req as PayloadRequest)
    }
    return { checked, updated }
  } catch (error) {
    if (ownTransaction) {
      await killTransaction(req as PayloadRequest)
    }
    throw error
  }
}
