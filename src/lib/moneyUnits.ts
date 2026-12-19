import type { Payload, PayloadRequest } from 'payload'

import { commitTransaction, createLocalReq, initTransaction, killTransaction } from 'payload'

import type { EcommerceSlugs } from './slugs.js'

import { getEcommerceSlugs } from './slugs.js'

type StoredDocument = Record<string, any>

/**
 * The money fields of one collection: a function that calls `visit` for every money value
 * of a stored document, with a setter that replaces it. Percentages (the `value` of a
 * percentage coupon) and quantities are not money and are not visited.
 */
type MoneyWalker = (doc: StoredDocument, visit: (value: number, set: (next: number) => void) => void) => void

const visitKeys = (target: StoredDocument | null | undefined, keys: string[], visit: Parameters<MoneyWalker>[1]) => {
  if (!target || typeof target !== 'object') {
    return
  }
  for (const key of keys) {
    const value = target[key]
    if (typeof value === 'number' && Number.isFinite(value)) {
      visit(value, (next) => {
        target[key] = next
      })
    }
  }
}

const visitRows = (rows: unknown, keys: string[], visit: Parameters<MoneyWalker>[1]) => {
  if (Array.isArray(rows)) {
    for (const row of rows) {
      visitKeys(row as StoredDocument, keys, visit)
    }
  }
}

/** Every money field of the plugin, by the key of its collection in `EcommerceSlugs`. */
const MONEY_FIELDS: Array<[keyof EcommerceSlugs, MoneyWalker]> = [
  [
    'products',
    (doc, visit) => {
      visitKeys(doc, ['price', 'compareAtPrice'], visit)
      visitRows(doc.variants, ['price'], visit)
    },
  ],
  ['carts', (doc, visit) => visitKeys(doc, ['subtotal'], visit)],
  [
    'coupons',
    (doc, visit) => {
      visitKeys(doc, doc.type === 'fixed' ? ['value', 'minPurchase', 'maxDiscount'] : ['minPurchase', 'maxDiscount'], visit)
    },
  ],
  [
    'orders',
    (doc, visit) => {
      visitKeys(doc, ['subtotal', 'tax', 'shipping', 'discount', 'total'], visit)
      visitRows(doc.items, ['price', 'total'], visit)
    },
  ],
]

/**
 * Reads every stored document of a collection through the database adapter, in id order
 * and in batches, and calls `each` for it. The adapter is used and not `payload.find`, so
 * no read hooks run and the document can be written back as it was stored.
 */
const eachStored = async (
  payload: Payload,
  collection: string,
  req: Partial<PayloadRequest> | undefined,
  each: (doc: StoredDocument) => Promise<void> | void,
  batchSize = 100,
) => {
  let lastId: number | string | undefined
  for (;;) {
    const batch = await payload.db.find<StoredDocument>({
      collection,
      limit: batchSize,
      req,
      sort: 'id',
      where: lastId === undefined ? {} : { id: { greater_than: lastId } },
    })
    for (const doc of batch.docs) {
      await each(doc)
    }
    if (batch.docs.length === 0 || !batch.hasNextPage) {
      return
    }
    lastId = batch.docs[batch.docs.length - 1].id
  }
}

/** The collections of `MONEY_FIELDS` that exist in this Payload instance, with their slugs. */
const moneyCollections = (payload: Payload) => {
  const slugs = getEcommerceSlugs(payload)
  return MONEY_FIELDS.map(([key, walk]) => ({ slug: slugs[key], walk })).filter(({ slug }) => payload.collections?.[slug])
}

const hasFraction = (doc: StoredDocument, walk: MoneyWalker) => {
  let found = false
  walk(doc, (value) => {
    found ||= !Number.isInteger(value)
  })
  return found
}

/**
 * Counts the stored documents with an amount that is not a whole number, which only a shop
 * that stored major units (19.99) before money became integer cents has.
 */
const countFractionalMoney = async (payload: Payload, req: Partial<PayloadRequest>): Promise<number> => {
  let count = 0
  for (const { slug, walk } of moneyCollections(payload)) {
    await eachStored(payload, slug, req, (doc) => {
      count += hasFraction(doc, walk) ? 1 : 0
    })
  }
  return count
}

export interface ConvertMoneyToCentsOptions {
  /** Documents read per query. Default: 100. */
  batchSize?: number
  /**
   * Convert even when every stored amount is already a whole number. Without it such a
   * database is left alone, because it is either on cents already or converted by an
   * earlier run. Pass it in a Payload migration, which Payload runs once per database, when
   * your major-unit prices may all be whole (18, never 18.50).
   */
  force?: boolean
  /**
   * The request of a Payload migration (`up({ payload, req })`), so the conversion runs in
   * the migration's transaction. Without it the function opens a transaction of its own.
   */
  req?: Partial<PayloadRequest>
}

export interface ConvertMoneyToCentsResult {
  /** Whether anything was converted. `false` when the database looked converted already. */
  converted: boolean
  /** Documents read. */
  checked: number
  /** Documents written. */
  updated: number
}

/**
 * Converts a shop that stored money in major units (19.99) to integer cents (1999): every
 * money value of products (price, compare-at price, variant prices), carts (subtotal),
 * coupons (minimum purchase, maximum discount and the value of fixed-amount coupons),
 * and orders (subtotal, tax, shipping, discount, total, and each line's price and total) is
 * multiplied by 100 and rounded. Percentages and quantities stay as they are.
 *
 * Running it twice would multiply by 100 twice, so it refuses a second run: when no stored
 * amount has a fraction it changes nothing and returns `converted: false`, unless `force`
 * is passed. A shop already on cents therefore never needs to call it.
 *
 * Documents are written through the database adapter, without hooks or validation, and all
 * in one transaction on a database that has them. On a database without transactions a run
 * that fails halfway leaves some documents converted; restore the backup and run it again.
 */
export const convertMoneyToCents = async (
  payload: Payload,
  { batchSize = 100, force = false, req: callerReq }: ConvertMoneyToCentsOptions = {},
): Promise<ConvertMoneyToCentsResult> => {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error(`convertMoneyToCents: batchSize ${String(batchSize)} is not a whole number of at least 1`)
  }

  const req: Partial<PayloadRequest> = callerReq ?? (await createLocalReq({}, payload))
  const ownTransaction = !callerReq && (await initTransaction(req as PayloadRequest))

  try {
    if (!force && (await countFractionalMoney(payload, req)) === 0) {
      payload.logger.warn(
        '@xtr-dev/payload-ecommerce: convertMoneyToCents changed nothing, because every stored amount is a whole number: ' +
          'the shop is on cents already, or was converted before. Pass `force: true` only if every amount is a whole number of major units.',
      )
      if (ownTransaction) {
        await commitTransaction(req as PayloadRequest)
      }
      return { checked: 0, converted: false, updated: 0 }
    }

    let checked = 0
    let updated = 0
    for (const { slug, walk } of moneyCollections(payload)) {
      await eachStored(
        payload,
        slug,
        req,
        async (doc) => {
          checked += 1
          let changed = false
          walk(doc, (value, set) => {
            set(Math.round(value * 100))
            changed = true
          })
          if (!changed) {
            return
          }
          // The whole stored document is written back, as `backfillProductDescriptionText`
          // does: on the SQL adapters a write of some fields of an array replaces its rows.
          const { id, ...fields } = doc
          await payload.db.updateOne({ collection: slug, data: fields, req, where: { id: { equals: id } } })
          updated += 1
        },
        batchSize,
      )
    }

    if (ownTransaction) {
      await commitTransaction(req as PayloadRequest)
    }
    return { checked, converted: true, updated }
  } catch (error) {
    if (ownTransaction) {
      await killTransaction(req as PayloadRequest)
    }
    throw error
  }
}

/**
 * Logs a warning at startup when a sample of the stored products and orders holds money
 * with a fraction: the database is still in major units and has to be converted with
 * `convertMoneyToCents`. Never stops the start.
 */
export const warnIfMoneyNotInCents = async (payload: Payload): Promise<void> => {
  // An instance without collections (a stand-in in a test) has nothing stored to look at.
  if (!payload.collections) {
    return
  }
  try {
    const slugs = getEcommerceSlugs(payload)
    let found = 0
    for (const [key, walk] of MONEY_FIELDS) {
      if ((key === 'products' || key === 'orders') && payload.collections?.[slugs[key]]) {
        const { docs } = await payload.db.find<StoredDocument>({ collection: slugs[key], limit: 50, sort: '-updatedAt' })
        found += docs.filter((doc) => hasFraction(doc, walk)).length
      }
    }
    if (found > 0) {
      payload.logger.warn(
        `@xtr-dev/payload-ecommerce: ${found} stored products or orders have amounts with decimals, such as 19.99. ` +
          'The plugin stores money in integer cents (1999), and these documents cannot be saved until they are converted. ' +
          'Run convertMoneyToCents once, as UPGRADING.md describes: ' +
          'https://github.com/xtr-dev/payload-ecommerce/blob/main/UPGRADING.md',
      )
    }
  } catch (error) {
    // A database whose tables a migration has yet to create, for example. The warning
    // must not keep Payload from starting.
    payload.logger.debug(
      `[payload-ecommerce] Could not check the unit of stored money: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}
