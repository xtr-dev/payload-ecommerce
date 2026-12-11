import type { Payload, PayloadRequest } from 'payload'

import { AtomicUpdateUnavailableError, claimUpdate } from '@xtr-dev/payload-tx'

import type { CartOrderRejection } from './orderRejection.js'
import type { DocumentId } from './relationships.js'

import { getRelationshipId } from './relationships.js'

/**
 * How a cart is kept from being ordered twice.
 *
 * `createOrderFromCart` reads a cart, creates an order from its lines and empties it.
 * Two calls that overlap would both read the full cart and both create an order. So the
 * call first claims the cart: it writes the current time to the cart's
 * `checkoutClaimedAt` field with one conditional statement ("set it, but only if it is
 * still empty"), which the database grants to one caller. Only the caller that got the
 * claim reads the lines and creates the order.
 *
 * The one field describes three states, together with the cart's lines:
 *
 * - empty: nobody is checking the cart out.
 * - set, and the cart has lines: a checkout is in progress. It ends by emptying the cart
 *   (the order was made) or by clearing the field (the order was refused or failed).
 * - set, and the cart has no lines: the cart was ordered. The value is then the moment
 *   the order was made. Saving new lines to the cart clears it (see the carts collection).
 *
 * A claim is only honoured for `CHECKOUT_CLAIM_MINUTES`. A process that dies between
 * the claim and the order leaves the field set, and on a database without transactions
 * nothing rolls that back. Without the time limit such a cart could never be ordered.
 */

/** Name of the cart field that holds the claim. */
export const CHECKOUT_CLAIM_FIELD = 'checkoutClaimedAt'

/**
 * Minutes a checkout's claim on a cart is honoured. After that the cart counts as
 * unclaimed again: a new `createOrderFromCart` call takes the claim over and the cart's
 * lines can be changed. It is far longer than a checkout takes, including slow
 * `beforeCreateOrder` and `afterCreateOrder` hooks, because a claim that lapses while
 * its checkout is still running lets a second call create a second order.
 */
export const CHECKOUT_CLAIM_MINUTES = 15

const CLAIM_LIFETIME_MS = CHECKOUT_CLAIM_MINUTES * 60_000

type ClaimMoment = Date | null | string | undefined

/** The claim as milliseconds since the epoch, or `undefined` when the field is empty or unreadable. */
export const checkoutClaimTime = (value: unknown): number | undefined => {
  if (typeof value !== 'string' && !(value instanceof Date)) {
    return undefined
  }

  const time = new Date(value).getTime()
  return Number.isNaN(time) ? undefined : time
}

/** Tells whether a claim made at `value` is still honoured at `now`. */
const isClaimLive = (value: unknown, now: Date): boolean => {
  const time = checkoutClaimTime(value)
  return time !== undefined && now.getTime() - time < CLAIM_LIFETIME_MS
}

/**
 * What a cart's claim field and lines say about it at `now`:
 *
 * - `checkout_in_progress`: claimed within the last `CHECKOUT_CLAIM_MINUTES`, with lines.
 * - `already_ordered`: emptied by an order within the last `CHECKOUT_CLAIM_MINUTES`.
 *   The mark is not read for longer than a claim, so that an empty cart found long after
 *   its order is reported as an empty cart and not as a repeated checkout.
 * - `undefined`: free to check out and to change.
 */
export const getCartCheckoutState = (
  cart: null | Record<string, unknown> | undefined,
  now: Date = new Date(),
): CartOrderRejection['reason'] | undefined => {
  if (!cart || !isClaimLive(cart[CHECKOUT_CLAIM_FIELD], now)) {
    return undefined
  }

  return Array.isArray(cart.items) && cart.items.length > 0 ? 'checkout_in_progress' : 'already_ordered'
}

/**
 * Tells whether two lists of cart lines hold the same products, variants and quantities
 * in the same order. Products are compared by id, so a list with populated products
 * equals the same list with ids.
 */
export const hasSameCartLines = (a: unknown, b: unknown): boolean => {
  const describe = (lines: unknown): string[] =>
    (Array.isArray(lines) ? lines : []).map((line: { product?: unknown; quantity?: unknown; variant?: unknown }) =>
      JSON.stringify([String(getRelationshipId(line?.product) ?? ''), line?.variant || null, line?.quantity ?? null]),
    )

  const [left, right] = [describe(a), describe(b)]
  return left.length === right.length && left.every((line, index) => line === right[index])
}

interface CartClaimWrite {
  cartsSlug: string
  cartId: DocumentId
  /** The value the field must still have for the write to happen. */
  expected: ClaimMoment
  /** The value to write: a moment to claim the cart, `null` to release it. */
  next: Date | null
  req?: PayloadRequest
}

/** Which Payload instances were already told that the cart claim is not atomic for them. */
const reportedFallbacks = new WeakSet<Payload>()

/**
 * Writes `next` to the cart's claim field if the field still holds `expected`, in one
 * atomic statement, and tells whether it did. Of several callers that expect the same
 * value, one gets `true`. Joins the transaction of `req` when it has one, so the write
 * is undone with that transaction.
 *
 * The statement goes straight to the database: the cart's hooks do not run for it and its
 * expiry date does not move.
 */
const writeCartClaim = async (
  payload: Payload,
  { cartsSlug, cartId, expected, next, req }: CartClaimWrite,
): Promise<boolean> => {
  try {
    return await claimUpdate(payload, {
      id: cartId,
      collection: cartsSlug,
      onlyIf: { [CHECKOUT_CLAIM_FIELD]: expected ?? null },
      req,
      set: { [CHECKOUT_CLAIM_FIELD]: next },
    })
  } catch (error) {
    // Thrown before anything is written, when the adapter is not one the statement exists
    // for or the field's column cannot be found. Every other error is a real failure.
    if (!(error instanceof AtomicUpdateUnavailableError)) {
      throw error
    }
  }

  // Non-atomic fallback: read, compare, write. Two simultaneous callers can both read the
  // expected value and both be told they wrote theirs, so two checkouts of one cart are
  // possible again. The host is told once.
  if (!reportedFallbacks.has(payload)) {
    reportedFallbacks.add(payload)
    payload.logger.warn(
      `[payload-ecommerce] No atomic cart claim for collection "${cartsSlug}" with database adapter "${payload.db.name ?? 'unknown'}": ` +
        'the adapter is not supported, its internals changed, or the table or column has a custom database name. ' +
        'Falling back to read-then-write, which lets two simultaneous checkouts of one cart both create an order.',
    )
  }

  const cart = await payload.findByID({
    id: cartId,
    collection: cartsSlug,
    depth: 0,
    disableErrors: true,
    overrideAccess: true,
    req,
  })
  if (!cart || checkoutClaimTime(cart[CHECKOUT_CLAIM_FIELD]) !== checkoutClaimTime(expected)) {
    return false
  }
  // The whole document is written back because not every adapter can update one field of
  // a document that has required fields.
  const { id: _id, ...fields } = cart
  await payload.db.updateOne({
    id: cartId,
    collection: cartsSlug,
    data: { ...fields, [CHECKOUT_CLAIM_FIELD]: next ? next.toISOString() : null },
    req,
  })
  return true
}

export interface CartCheckoutParams {
  cartsSlug: string
  cartId: DocumentId
  req?: PayloadRequest
}

/** The outcome of `claimCartForCheckout`. */
export type CartCheckoutClaim =
  /** The caller holds the cart. `claimedAt` identifies the claim when it is released. */
  | { claimedAt: Date; status: 'claimed' }
  /** Another checkout holds the cart, or the cart was ordered and not changed since. */
  | { reason: CartOrderRejection['reason']; status: 'refused' }
  /** No cart has this id. */
  | { status: 'missing' }

/**
 * Claims a cart for one checkout. Of several simultaneous callers one gets
 * `status: 'claimed'` and must end with `releaseCartCheckout` (when no order was made) or
 * by emptying the cart and setting the field to the moment of the order (when one was).
 *
 * A claim older than `CHECKOUT_CLAIM_MINUTES` belongs to a checkout that never finished.
 * It is taken over, again with one conditional statement on the value that was read, so
 * that of several callers who find the same abandoned claim one takes it.
 *
 * Inside a transaction on MongoDB a lost claim is not reported as `refused`: the
 * database aborts the losing transaction with a write conflict, which is thrown.
 */
export const claimCartForCheckout = async (
  payload: Payload,
  { cartsSlug, cartId, req }: CartCheckoutParams,
): Promise<CartCheckoutClaim> => {
  // Two rounds: the second is for a claim that was released between the refused
  // statement and the read that looks for the reason.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const claimedAt = new Date()
    if (await writeCartClaim(payload, { cartId, cartsSlug, expected: null, next: claimedAt, req })) {
      return { claimedAt, status: 'claimed' }
    }

    const cart = await payload.findByID({
      id: cartId,
      collection: cartsSlug,
      depth: 0,
      disableErrors: true,
      overrideAccess: true,
      req,
    })
    if (!cart) {
      return { status: 'missing' }
    }

    const heldSince: unknown = cart[CHECKOUT_CLAIM_FIELD]
    if (checkoutClaimTime(heldSince) === undefined) {
      continue
    }

    const reason = getCartCheckoutState(cart, claimedAt)
    if (reason) {
      return { reason, status: 'refused' }
    }

    const tookOver = await writeCartClaim(payload, {
      cartId,
      cartsSlug,
      expected: heldSince as Date | string,
      next: claimedAt,
      req,
    })
    if (tookOver) {
      return { claimedAt, status: 'claimed' }
    }
  }

  // Someone else claimed, released or took over the cart each time this call looked.
  return { reason: 'checkout_in_progress', status: 'refused' }
}

/**
 * Gives up the claim made at `claimedAt`, so the cart can be checked out again at once.
 * Does nothing when the field no longer holds that moment: the claim was undone with its
 * transaction, or lapsed and was taken over by another checkout, whose claim must stay.
 *
 * Never throws. It runs while another error is on its way to the caller, which is the
 * error the caller has to see; a claim that could not be released lapses by itself.
 */
export const releaseCartCheckout = async (
  payload: Payload,
  { cartsSlug, cartId, claimedAt, req }: { claimedAt: Date } & CartCheckoutParams,
): Promise<void> => {
  try {
    await writeCartClaim(payload, { cartId, cartsSlug, expected: claimedAt, next: null, req })
  } catch (error) {
    payload.logger.warn(
      `[payload-ecommerce] Could not release the checkout claim on cart ${String(cartId)}; ` +
        `it lapses ${CHECKOUT_CLAIM_MINUTES} minutes after it was made. ` +
        `Cause: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}
