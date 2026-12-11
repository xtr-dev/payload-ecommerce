import type { Payload, PayloadRequest } from 'payload'

import {
  AtomicUpdateUnavailableError,
  claimUpdate,
  executeSqlUpdate,
  getTransactionSession,
  resolveSqlTable,
  sqlIdentifier,
  sqlIdLiteral,
  sqlLiteral,
  toSnakeCase,
} from '@xtr-dev/payload-tx'

import type { DocumentId } from './relationships.js'

import { getAllowFractionalQuantities, QUANTITY_DECIMALS, roundQuantity } from './quantity.js'

/**
 * Atomic counter updates for stock and coupon usage.
 *
 * Payload's own API can only write absolute values ("set quantity to 4"), so reducing stock
 * through it means reading the quantity and writing back quantity − n. Two orders doing
 * that at the same time both read the same quantity and both succeed, overselling the
 * product. The functions here instead send one conditional statement to the database
 * ("subtract n, but only if at least n is left"), which the database applies to one order
 * at a time:
 *
 * - MongoDB (`@payloadcms/db-mongodb`): `updateOne` with `$inc` and the condition in the
 *   filter, on the adapter's Mongoose model.
 * - SQL (`@payloadcms/db-sqlite`, `@payloadcms/db-postgres`): one
 *   `UPDATE … SET x = x + n WHERE … RETURNING id` through the adapter's `execute`.
 * - Any other adapter, or a schema in which the expected table or column cannot be found
 *   (for example a field given a custom `dbName`): a read followed by `payload.update`.
 *   That fallback is correct for one order at a time but can oversell under concurrency.
 *
 * `claimOrderRelease` uses the same technique for a flag instead of a counter: "clear this
 * flag, but only if it is still set", so that of several simultaneous cancellations of one
 * order exactly one gives the order's stock and coupon use back.
 *
 * All of them run in the transaction of the `req` they are given, when it has one.
 *
 * The parts that are the same for any plugin come from `@xtr-dev/payload-tx`: finding the
 * request's transaction, writing values into SQL text, running the statement so that a
 * refused one leaves a Postgres transaction usable, and the flag claim (`claimUpdate`).
 * What is here is what only this plugin knows: its field names, and how a missing stock
 * quantity, usage count or usage limit is read.
 */

/** The part of the Mongoose adapter used here, which is not in Payload's types. */
interface MongooseInternals {
  collections?: Record<
    string,
    {
      updateOne: (
        filter: Record<string, unknown>,
        update: Array<Record<string, unknown>> | Record<string, unknown>,
        options: Record<string, unknown>,
      ) => Promise<{ matchedCount?: number }>
    }
  >
}

const usesMongoose = (payload: Payload): boolean => payload.db.name === 'mongoose'

/**
 * Resolves the SQL table of a collection (or of one of its array fields) and checks that
 * it has the columns the statement is about to use. Returns `undefined` when the caller
 * has to use its non-atomic fallback: the schema differs from what is expected, or the
 * adapter is not one of Payload's Postgres or SQLite adapters. The second check is by
 * name because values can only be written into a statement for a database whose rules
 * for literals are known.
 */
const resolveTable = (payload: Payload, defaultTableName: string, columns: string[]): string | undefined =>
  payload.db.name === 'postgres' || payload.db.name === 'sqlite'
    ? resolveSqlTable(payload, defaultTableName, columns)
    : undefined

/** Which fallbacks have already been reported, per Payload instance. */
const reportedFallbacks = new WeakMap<Payload, Set<string>>()

/**
 * Logs, once per Payload instance and per kind of update, that the atomic statement is not
 * available and the read-then-write fallback is used instead. Without this the fallback
 * would be silent, and the first sign of it would be oversold stock under load: the
 * statements rely on parts of the database adapters that are not public API and can
 * change in a Payload release.
 */
const warnAboutFallback = (payload: Payload, what: string, collection: string): void => {
  const key = `${what}:${collection}`
  const reported = reportedFallbacks.get(payload) ?? new Set<string>()
  if (reported.has(key)) {
    return
  }
  reported.add(key)
  reportedFallbacks.set(payload, reported)

  payload.logger.warn(
    `[payload-ecommerce] No atomic ${what} update for collection "${collection}" with database adapter "${payload.db.name ?? 'unknown'}": ` +
      'the adapter is not supported, its internals changed, or the table or column has a custom database name. ' +
      'Falling back to read-then-write, which can oversell stock or miscount under concurrent requests.',
  )
}

const runMongoUpdate = async (
  payload: Payload,
  collection: string,
  filter: Record<string, unknown>,
  /** An update document, or an aggregation pipeline when the new value is computed. */
  update: Array<Record<string, unknown>> | Record<string, unknown>,
  req?: PayloadRequest,
): Promise<boolean> => {
  const model = (payload.db as unknown as MongooseInternals).collections?.[collection]
  if (!model) {
    throw new Error(`Collection "${collection}" has no Mongoose model`)
  }

  // The session of the request's transaction, so the update is part of it.
  const session = await getTransactionSession(payload, req)
  // `timestamps: false` keeps `updatedAt` as it is, the same as the SQL statement does;
  // a stock movement caused by an order is not an edit of the product.
  const result = await model.updateOne(filter, update, { session, timestamps: false })

  return (result.matchedCount ?? 0) > 0
}

export interface AdjustStockParams {
  productsSlug: string
  productId: DocumentId
  /**
   * Name of the variant whose own `inventory` number is adjusted. Leave undefined to adjust
   * the product's `inventory.quantity`.
   */
  variant?: string
  /**
   * Units to add (positive, when stock is restored) or remove (negative, when an order
   * takes stock). Removing only happens when at least that many units are left.
   */
  delta: number
  req?: PayloadRequest
}

/**
 * Adds `delta` units to a product's (or variant's) stock in one atomic step. Returns
 * `false`, leaving the stock untouched, when units are being removed and fewer are left
 * than requested, or when the product or variant does not exist.
 *
 * Whole units are added as they are. When `delta` has decimals, or the shop sells
 * fractions (`allowFractionalQuantities`) and the stock may therefore have them, the new
 * stock is rounded to `QUANTITY_DECIMALS` in the same statement. SQLite and MongoDB keep
 * these numbers in binary floating point, where 0.3 − 0.1 − 0.1 − 0.1 is not 0 but
 * 5.5e-17 or −2.7e-17: the first refuses the next order for what should be left, and the
 * second is a negative stock that the products collection refuses to save.
 */
export const adjustStock = async (
  payload: Payload,
  { productsSlug, productId, variant, delta, req }: AdjustStockParams,
): Promise<boolean> => {
  const needed = delta < 0 ? -delta : 0
  const rounds = !Number.isInteger(delta) || getAllowFractionalQuantities(payload)

  if (usesMongoose(payload)) {
    if (variant !== undefined && rounds) {
      // A computed value needs a pipeline, and a pipeline cannot address "the array
      // element the filter matched", so the variants are mapped and the one meant is
      // replaced. Its condition repeats the filter's, which keeps a variant that is
      // short from being changed when another row carries the same name.
      const isTarget = {
        $and: [
          { $eq: ['$$row.name', variant] },
          { $isNumber: '$$row.inventory' },
          ...(needed > 0 ? [{ $gte: ['$$row.inventory', needed] }] : []),
        ],
      }
      return await runMongoUpdate(
        payload,
        productsSlug,
        {
          _id: productId,
          variants: { $elemMatch: { name: variant, inventory: needed > 0 ? { $gte: needed } : { $type: 'number' } } },
        },
        [
          {
            $set: {
              variants: {
                $map: {
                  as: 'row',
                  in: {
                    $cond: [
                      isTarget,
                      {
                        $mergeObjects: [
                          '$$row',
                          { inventory: { $round: [{ $add: ['$$row.inventory', delta] }, QUANTITY_DECIMALS] } },
                        ],
                      },
                      '$$row',
                    ],
                  },
                  input: '$variants',
                },
              },
            },
          },
        ],
        req,
      )
    }

    if (variant !== undefined) {
      // $inc fails on a null value, so the variant must hold a number; callers only target
      // a variant whose inventory is numeric (see resolveStockTarget).
      return await runMongoUpdate(
        payload,
        productsSlug,
        {
          _id: productId,
          variants: { $elemMatch: { name: variant, inventory: needed > 0 ? { $gte: needed } : { $type: 'number' } } },
        },
        { $inc: { 'variants.$.inventory': delta } },
        req,
      )
    }

    const adjusted = await runMongoUpdate(
      payload,
      productsSlug,
      { _id: productId, 'inventory.quantity': needed > 0 ? { $gte: needed } : { $type: 'number' } },
      rounds
        ? [
            {
              $set: {
                'inventory.quantity': { $round: [{ $add: ['$inventory.quantity', delta] }, QUANTITY_DECIMALS] },
              },
            },
          ]
        : { $inc: { 'inventory.quantity': delta } },
      req,
    )
    if (adjusted || needed > 0) {
      return adjusted
    }

    // Restoring stock on a product whose quantity was never filled in: $inc cannot add to
    // a missing-or-null value inside a filter that requires a number, so the quantity is
    // set instead. The filter still excludes numbers, so a concurrent restore is not lost.
    return await runMongoUpdate(
      payload,
      productsSlug,
      { _id: productId, 'inventory.quantity': { $not: { $type: 'number' } } },
      { $set: { 'inventory.quantity': delta } },
      req,
    )
  }

  const tableName = toSnakeCase(productsSlug)
  const table =
    variant !== undefined
      ? resolveTable(payload, `${tableName}_variants`, ['id', '_parent_id', 'name', 'inventory'])
      : resolveTable(payload, tableName, ['id', 'inventory_quantity'])

  if (table) {
    // The adapter's `execute` takes no parameters, so every value is written into the
    // statement by the literal helpers, which escape text and refuse what is no number.
    const column = sqlIdentifier(variant !== undefined ? 'inventory' : 'inventory_quantity')
    // A variant name that is not text would be written as another kind of literal and
    // compared with the name column by the database's conversion rules.
    if (variant !== undefined && typeof variant !== 'string') {
      throw new Error(`Expected text as variant name but got ${typeof variant}`)
    }
    const row =
      variant !== undefined
        ? `"_parent_id" = ${sqlIdLiteral(payload, productId)} AND "name" = ${sqlLiteral(payload, variant)}`
        : `"id" = ${sqlIdLiteral(payload, productId)}`
    const enough = needed > 0 ? ` AND COALESCE(${column}, 0) >= ${sqlLiteral(payload, needed)}` : ''
    const sum = `COALESCE(${column}, 0) + ${sqlLiteral(payload, delta)}`
    const next = rounds ? `ROUND(${sum}, ${sqlLiteral(payload, QUANTITY_DECIMALS)})` : sum

    return await executeSqlUpdate(
      payload,
      req,
      `UPDATE ${table} SET ${column} = ${next} WHERE ${row}${enough} RETURNING "id"`,
    )
  }

  // Non-atomic fallback: read, check, write.
  warnAboutFallback(payload, variant !== undefined ? 'variant stock' : 'stock', productsSlug)
  const product = await payload.findByID({
    id: productId,
    collection: productsSlug,
    depth: 0,
    disableErrors: true,
    overrideAccess: true,
    req,
  })
  if (!product) {
    return false
  }

  if (variant !== undefined) {
    const variants: Array<{ inventory?: null | number; name?: string }> = [...(product.variants || [])]
    const index = variants.findIndex((candidate) => candidate.name === variant)
    if (index === -1 || (variants[index].inventory || 0) < needed) {
      return false
    }
    variants[index] = { ...variants[index], inventory: roundQuantity((variants[index].inventory || 0) + delta) }
    await payload.update({ id: productId, collection: productsSlug, data: { variants }, overrideAccess: true, req })
    return true
  }

  const quantity = product.inventory?.quantity || 0
  if (quantity < needed) {
    return false
  }
  await payload.update({
    id: productId,
    collection: productsSlug,
    data: { inventory: { ...product.inventory, quantity: roundQuantity(quantity + delta) } },
    overrideAccess: true,
    req,
  })
  return true
}

export interface AdjustCouponUsageParams {
  couponsSlug: string
  couponId: DocumentId
  /** +1 when an order uses the coupon, −1 when that order is cancelled or refunded. */
  delta: -1 | 1
  req?: PayloadRequest
}

/**
 * Changes a coupon's `usageCount` by one in a single atomic step. Counting a use returns
 * `false`, leaving the count untouched, when the coupon's `usageLimit` is already reached,
 * so concurrent orders cannot take a coupon past its limit. Giving a use back returns
 * `false` when the count is already 0. Both return `false` when the coupon does not exist.
 */
export const adjustCouponUsage = async (
  payload: Payload,
  { couponsSlug, couponId, delta, req }: AdjustCouponUsageParams,
): Promise<boolean> => {
  if (usesMongoose(payload)) {
    if (delta < 0) {
      return await runMongoUpdate(
        payload,
        couponsSlug,
        { _id: couponId, usageCount: { $gt: 0 } },
        { $inc: { usageCount: -1 } },
        req,
      )
    }

    const underLimit = {
      $or: [
        // No limit: the field is missing, null or 0.
        { usageLimit: { $in: [null, 0] } },
        { $expr: { $lt: [{ $ifNull: ['$usageCount', 0] }, '$usageLimit'] } },
      ],
    }
    const counted = await runMongoUpdate(
      payload,
      couponsSlug,
      { _id: couponId, usageCount: { $type: 'number' }, ...underLimit },
      { $inc: { usageCount: 1 } },
      req,
    )
    if (counted) {
      return true
    }

    // A coupon whose usageCount is missing or null ($inc cannot add to null): first use.
    return await runMongoUpdate(
      payload,
      couponsSlug,
      { _id: couponId, usageCount: { $not: { $type: 'number' } }, ...underLimit },
      { $set: { usageCount: 1 } },
      req,
    )
  }

  const table = resolveTable(payload, toSnakeCase(couponsSlug), ['id', 'usage_count', 'usage_limit'])
  if (table) {
    const condition =
      delta < 0
        ? `COALESCE("usage_count", 0) > 0`
        : `(COALESCE("usage_limit", 0) = 0 OR COALESCE("usage_count", 0) < "usage_limit")`

    return await executeSqlUpdate(
      payload,
      req,
      `UPDATE ${table} SET "usage_count" = COALESCE("usage_count", 0) + ${sqlLiteral(payload, delta)} WHERE "id" = ${sqlIdLiteral(payload, couponId)} AND ${condition} RETURNING "id"`,
    )
  }

  // Non-atomic fallback: read, check, write.
  warnAboutFallback(payload, 'coupon usage', couponsSlug)
  const coupon = await payload.findByID({
    id: couponId,
    collection: couponsSlug,
    depth: 0,
    disableErrors: true,
    overrideAccess: true,
    req,
  })
  if (!coupon) {
    return false
  }

  const usageCount = coupon.usageCount || 0
  if (delta < 0 ? usageCount <= 0 : Boolean(coupon.usageLimit) && usageCount >= coupon.usageLimit) {
    return false
  }
  await payload.update({
    id: couponId,
    collection: couponsSlug,
    data: { usageCount: usageCount + delta },
    overrideAccess: true,
    req,
  })
  return true
}

/**
 * The order fields that record what an order still holds: `inventoryReduced` while it
 * holds stock, `couponUsageCounted` while it counts as a use of its coupon.
 */
export type OrderHoldFlag = 'couponUsageCounted' | 'inventoryReduced'

export interface ClaimOrderReleaseParams {
  ordersSlug: string
  orderId: DocumentId
  flag: OrderHoldFlag
  req?: PayloadRequest
}

/**
 * Clears one of an order's hold flags in a single atomic step and tells whether this call
 * was the one that cleared it. Only the caller that gets `true` may give back what the flag
 * stands for (the order's stock, or its coupon use): when an order is cancelled and
 * refunded at the same moment, or cancelled twice, every caller but one gets `false`.
 * Also returns `false` when the flag was not set or the order does not exist.
 */
export const claimOrderRelease = async (
  payload: Payload,
  { ordersSlug, orderId, flag, req }: ClaimOrderReleaseParams,
): Promise<boolean> => {
  try {
    return await claimUpdate(payload, {
      id: orderId,
      collection: ordersSlug,
      onlyIf: { [flag]: true },
      req,
      set: { [flag]: false },
    })
  } catch (error) {
    // Thrown before anything is written, when the adapter is not one the statement exists
    // for or the flag's column cannot be found. Every other error is a real failure.
    if (!(error instanceof AtomicUpdateUnavailableError)) {
      throw error
    }
  }

  // Non-atomic fallback: read, check, write. Two simultaneous callers can both read the
  // flag as set and both be told they cleared it.
  warnAboutFallback(payload, `order ${flag}`, ordersSlug)
  const order = await payload.findByID({
    id: orderId,
    collection: ordersSlug,
    depth: 0,
    disableErrors: true,
    overrideAccess: true,
    req,
  })
  if (!order?.[flag]) {
    return false
  }
  // The whole document is written back because not every adapter can update one field of
  // a document that has required fields.
  const { id: _id, ...fields } = order
  await payload.db.updateOne({
    id: orderId,
    collection: ordersSlug,
    data: { ...fields, [flag]: false },
    req,
  })
  return true
}
