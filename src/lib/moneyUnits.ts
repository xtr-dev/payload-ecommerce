import type { Field, FindArgs, Payload, PayloadRequest } from 'payload'

import { commitTransaction, createLocalReq, initTransaction, killTransaction } from 'payload'

import type { EcommerceSlugs } from './slugs.js'

import { getEcommerceSlugs } from './slugs.js'

type StoredDocument = Record<string, any>

type Visit = (value: number, set: (next: number) => void) => void

/** The field configs of a collection, as `payload.collections[slug].config.fields` holds them. */
type Fields = readonly Field[]

/**
 * What a walker needs to know of the collection: its fields, to tell a localized field or
 * array, and the codes of the configured locales, whose values a localized field stores.
 */
interface Schema {
  fields: Fields
  locales: string[]
}

/**
 * The money fields of one collection: a function that calls `visit` for every money value
 * of a stored document, with a setter that replaces it. Percentages (the `value` of a
 * percentage coupon) and quantities are not money and are not visited.
 */
type MoneyWalker = (doc: StoredDocument, visit: Visit, schema: Schema) => void

/**
 * The field called `name` among `fields`, also inside the layout fields that store no
 * value of their own (rows, collapsibles and tabs without a name).
 */
const findField = (fields: Fields | undefined, name: string): Field | undefined => {
  for (const field of fields ?? []) {
    if ('name' in field && field.name === name) {
      return field
    }
    if (field.type === 'row' || field.type === 'collapsible') {
      const found = findField(field.fields, name)
      if (found) {
        return found
      }
    }
    if (field.type === 'tabs') {
      for (const tab of field.tabs) {
        const found = 'name' in tab && tab.name ? undefined : findField(tab.fields, name)
        if (found) {
          return found
        }
      }
    }
  }
  return undefined
}

const isLocalized = (field: Field | undefined) => Boolean(field && 'localized' in field && field.localized)

const isPlainObject = (value: unknown): value is StoredDocument =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/**
 * Calls `visit` for the amount `target[key]`. A localized field stores one amount per locale,
 * which the adapter reads as an object such as `{ en: 18, nl: 20 }`: each configured locale
 * of it is visited.
 */
const visitAmount = (target: StoredDocument, key: string, field: Field | undefined, locales: string[], visit: Visit) => {
  const value = target[key]
  if (typeof value === 'number' && Number.isFinite(value)) {
    visit(value, (next) => {
      target[key] = next
    })
  } else if (isLocalized(field) && isPlainObject(value)) {
    for (const locale of locales) {
      const amount = value[locale]
      if (typeof amount === 'number' && Number.isFinite(amount)) {
        visit(amount, (next) => {
          value[locale] = next
        })
      }
    }
  }
}

const visitKeys = (target: StoredDocument | null | undefined, keys: string[], fields: Fields | undefined, locales: string[], visit: Visit) => {
  if (!isPlainObject(target)) {
    return
  }
  for (const key of keys) {
    visitAmount(target, key, findField(fields, key), locales, visit)
  }
}

/**
 * Visits `keys` in every row of the array `name`. A localized array stores rows per locale,
 * read as an object such as `{ en: [...], nl: [...] }`: the rows of each configured locale are
 * visited.
 */
const visitRows = (doc: StoredDocument, name: string, keys: string[], { fields, locales }: Schema, visit: Visit) => {
  const field = findField(fields, name)
  const rowFields = field && 'fields' in field ? field.fields : undefined
  const value = doc[name]
  const rowLists = Array.isArray(value)
    ? [value]
    : isLocalized(field) && isPlainObject(value)
      ? locales.map((locale) => value[locale]).filter(Array.isArray)
      : []
  for (const rows of rowLists) {
    for (const row of rows) {
      visitKeys(row as StoredDocument, keys, rowFields, locales, visit)
    }
  }
}

/** Every money field of the plugin, by the key of its collection in `EcommerceSlugs`. */
const MONEY_FIELDS: Array<[keyof EcommerceSlugs, MoneyWalker]> = [
  [
    'products',
    (doc, visit, schema) => {
      visitKeys(doc, ['price', 'compareAtPrice'], schema.fields, schema.locales, visit)
      visitRows(doc, 'variants', ['price'], schema, visit)
    },
  ],
  ['carts', (doc, visit, schema) => visitKeys(doc, ['subtotal'], schema.fields, schema.locales, visit)],
  [
    'coupons',
    (doc, visit, schema) => {
      const keys = doc.type === 'fixed' ? ['value', 'minPurchase', 'maxDiscount'] : ['minPurchase', 'maxDiscount']
      visitKeys(doc, keys, schema.fields, schema.locales, visit)
    },
  ],
  [
    'orders',
    (doc, visit, schema) => {
      // The ledger amounts are 0 until `backfillOrderLedger` runs, but a shop that ran it before
      // the conversion has them in major units like the rest of the order.
      visitKeys(doc, ['subtotal', 'tax', 'shipping', 'discount', 'total', 'amountPaid', 'amountRefunded', 'amountDue'], schema.fields, schema.locales, visit)
      visitRows(doc, 'items', ['price', 'total'], schema, visit)
    },
  ],
]

/**
 * An amount in major units as integer cents: `value` × 100, rounded half away from zero.
 * The multiplication is done on the decimal digits of the number and not on its binary
 * value, in which 1.005 × 100 is 100.49999999999999 and would round to 100.
 */
const toCents = (value: number): number => {
  const [digits, exponent = '0'] = String(Math.abs(value)).split('e')
  const cents = Math.round(Number(`${digits}e${Number(exponent) + 2}`))
  return value < 0 ? -cents : cents
}

/**
 * Reads every stored document of a collection through the database adapter, in id order
 * and in batches, and calls `each` for it. The adapter is used and not `payload.find`, so
 * no read hooks run and the document can be written back as it was stored. With
 * `versions` it reads the collection's versions instead: drafts and history.
 */
const eachStored = async (
  payload: Payload,
  { collection, versions }: { collection: string; versions: boolean },
  req: Partial<PayloadRequest> | undefined,
  each: (doc: StoredDocument) => Promise<void> | void,
  batchSize = 100,
) => {
  let lastId: number | string | undefined
  for (;;) {
    const query: FindArgs = {
      collection,
      limit: batchSize,
      pagination: false,
      req,
      sort: 'id',
      where: lastId === undefined ? {} : { id: { greater_than: lastId } },
    }
    const batch = versions ? await payload.db.findVersions<StoredDocument>(query) : await payload.db.find<StoredDocument>(query)
    for (const doc of batch.docs) {
      await each(doc as StoredDocument)
    }
    // A batch shorter than the limit is the last one. `hasNextPage` is not used: the
    // MongoDB adapter's `findVersions` reports `false` after the first batch.
    if (batch.docs.length < batchSize) {
      return
    }
    lastId = batch.docs[batch.docs.length - 1].id
  }
}

/**
 * Where money is stored: each collection of `MONEY_FIELDS` that exists in this Payload
 * instance, and its versions collection when it has versions (with or without drafts).
 * `walk` takes a stored document or version as the adapter reads it, and `write` stores it
 * back whole.
 */
interface MoneyStore {
  collection: string
  versions: boolean
  walk: (doc: StoredDocument, visit: Visit) => void
  write: (doc: StoredDocument, req: Partial<PayloadRequest>) => Promise<unknown>
}

const moneyStores = (payload: Payload): MoneyStore[] => {
  const slugs = getEcommerceSlugs(payload)
  const localization = payload.config?.localization
  const locales = localization ? localization.localeCodes : []
  return MONEY_FIELDS.flatMap(([key, walk]) => {
    const collection = slugs[key]
    const config = payload.collections?.[collection]?.config
    if (!config) {
      return []
    }
    const schema: Schema = { fields: config.fields, locales }
    // The whole stored document is written back, as `backfillProductDescriptionText`
    // does: on the SQL adapters a write of some fields of an array replaces its rows.
    const stores: MoneyStore[] = [
      {
        collection,
        versions: false,
        walk: (doc, visit) => walk(doc, visit, schema),
        write: ({ id, ...data }, req) => payload.db.updateOne({ collection, data, req, where: { id: { equals: id } } }),
      },
    ]
    if (config.versions) {
      stores.push({
        collection,
        versions: true,
        walk: (doc, visit) => walk(doc.version, visit, schema),
        write: ({ id, ...versionData }, req) =>
          payload.db.updateVersion({ id, collection, req, versionData: versionData as Parameters<Payload['db']['updateVersion']>[0]['versionData'] }),
      })
    }
    return stores
  })
}

const hasFraction = (doc: StoredDocument, walk: MoneyStore['walk']) => {
  let found = false
  walk(doc, (value) => {
    found ||= !Number.isInteger(value)
  })
  return found
}

/**
 * Counts the stored documents and versions with an amount that is not a whole number,
 * which only a shop that stored major units (19.99) before money became integer cents has.
 */
const countFractionalMoney = async (payload: Payload, req: Partial<PayloadRequest>): Promise<number> => {
  let count = 0
  for (const store of moneyStores(payload)) {
    await eachStored(payload, store, req, (doc) => {
      count += hasFraction(doc, store.walk) ? 1 : 0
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
  /**
   * Versions written: drafts and history of a collection with versions, such as products
   * with drafts. Without them a publish would bring back a price in major units.
   */
  updatedVersions: number
}

/**
 * Converts a shop that stored money in major units (19.99) to integer cents (1999): every
 * money value of products (price, compare-at price, variant prices), carts (subtotal),
 * coupons (minimum purchase, maximum discount and the value of fixed-amount coupons),
 * and orders (subtotal, tax, shipping, discount, total, the ledger amounts `amountPaid`,
 * `amountRefunded` and `amountDue`, and each line's price and total) is
 * multiplied by 100 and rounded half away from zero, on the decimal digits of the amount
 * (1.005 becomes 101). Percentages and quantities stay as they are. A collection with
 * versions has its versions converted too (drafts and history), and a localized money field
 * or array has every configured locale converted.
 *
 * Running it twice would multiply by 100 twice, so it refuses a second run: when no stored
 * amount (in documents or versions) has a fraction it changes nothing and returns
 * `converted: false`, unless `force` is passed. Whether a shop needs it depends on the unit
 * its database stores, not on how it rounded: a shop that stored cents never calls it.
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
        '@xtr-dev/payload-ecommerce: convertMoneyToCents changed nothing, because every stored amount is a whole number. ' +
          'Look at what your database stores for a product whose price you know: a price of 19.99 stored as 1999 is in cents ' +
          '(on cents already, or converted before), and needs nothing. Stored as 19.99, or as 18 for a price of 18.00, it is in major units. ' +
          'Pass `force: true` only in that last case. How you rounded money before does not tell which you have.',
      )
      if (ownTransaction) {
        await commitTransaction(req as PayloadRequest)
      }
      return { checked: 0, converted: false, updated: 0, updatedVersions: 0 }
    }

    let checked = 0
    let updated = 0
    let updatedVersions = 0
    for (const store of moneyStores(payload)) {
      await eachStored(
        payload,
        store,
        req,
        async (doc) => {
          let changed = false
          store.walk(doc, (value, set) => {
            set(toCents(value))
            changed = true
          })
          if (!store.versions) {
            checked += 1
          }
          if (!changed) {
            return
          }
          await store.write(doc, req)
          if (store.versions) {
            updatedVersions += 1
          } else {
            updated += 1
          }
        },
        batchSize,
      )
    }

    if (ownTransaction) {
      await commitTransaction(req as PayloadRequest)
    }
    return { checked, converted: true, updated, updatedVersions }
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
    for (const store of moneyStores(payload)) {
      if (!store.versions && (store.collection === slugs.products || store.collection === slugs.orders)) {
        const { docs } = await payload.db.find<StoredDocument>({ collection: store.collection, limit: 50, sort: '-updatedAt' })
        found += docs.filter((doc) => hasFraction(doc, store.walk)).length
      }
    }
    if (found > 0) {
      payload.logger.warn(
        `@xtr-dev/payload-ecommerce: ${found} stored products or orders have amounts with decimals, such as 19.99. ` +
          'The plugin stores money in integer cents (1999), and refuses a change to an amount of these documents until they are converted. ' +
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
