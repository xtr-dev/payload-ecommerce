import type { PayloadRequest } from 'payload'

/**
 * How often an order is written with a newly generated number before a collision on the
 * number is given up on. One collision needs two orders in the same millisecond that
 * draw the same three digits; five in a row do not happen by chance, so reaching the
 * limit means something else refuses the number (a host hook that sets the same one
 * every time), and repeating further would only delay that error.
 */
export const ORDER_NUMBER_ATTEMPTS = 5

/**
 * The numbers this process generated for the millisecond in `issuedAt`. Orders created
 * at the same moment by one server look for a stored order with their number before
 * either of them is written, so that lookup cannot keep them apart; this memory can. It
 * holds one millisecond's worth of numbers and is emptied when the clock moves on.
 */
const issued = new Set<string>()
let issuedAt = 0

/** `ORD-`, the time in milliseconds and three random digits, for example `ORD-1797001548698-790`. */
const draw = (timestamp: number): string =>
  `ORD-${timestamp}-${Math.floor(Math.random() * 1000)
    .toString()
    .padStart(3, '0')}`

/**
 * Generates an order number that this process has not handed out before. Another server
 * can still generate the same number in the same millisecond; `isOrderNumberTaken` and
 * the unique index on the field deal with that.
 */
export const generateOrderNumber = (): string => {
  const timestamp = Date.now()
  if (timestamp !== issuedAt) {
    issued.clear()
    issuedAt = timestamp
  }

  let number = draw(timestamp)
  // A millisecond has a thousand numbers. When a burst has used a large part of them,
  // drawing at random stops being quick, so the remaining tries walk the digits in order.
  for (let attempt = 0; issued.has(number) && attempt < 1000; attempt += 1) {
    number =
      attempt < 20 ? draw(timestamp) : `ORD-${timestamp}-${(attempt - 20).toString().padStart(3, '0')}`
  }

  issued.add(number)
  return number
}

/**
 * Tells whether a stored order already has this number. It reads inside the request's
 * transaction when there is one, so it sees what that transaction wrote, and it cannot
 * see an order that another transaction has not committed yet.
 */
export const isOrderNumberTaken = async (
  req: PayloadRequest,
  ordersSlug: string,
  orderNumber: string,
): Promise<boolean> => {
  const { docs } = await req.payload.find({
    collection: ordersSlug,
    depth: 0,
    limit: 1,
    overrideAccess: true,
    pagination: false,
    req,
    where: { orderNumber: { equals: orderNumber } },
  })

  return docs.length > 0
}

/**
 * Tells whether `error` is the database refusing an order because its `orderNumber` is
 * already in use: Payload's ValidationError for the unique index, on that field alone.
 * A validation error that names other fields as well is about what the caller sent, and
 * a new number would not help it.
 */
export const isOrderNumberCollision = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null || (error as { name?: unknown }).name !== 'ValidationError') {
    return false
  }

  const errors = (error as { data?: { errors?: Array<{ path?: unknown }> } }).data?.errors
  return Array.isArray(errors) && errors.length > 0 && errors.every((entry) => entry?.path === 'orderNumber')
}
