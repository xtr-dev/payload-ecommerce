/**
 * Asks a cart or coupon helper for the stored documents instead of its customer-safe
 * result.
 *
 * By default these helpers return a result that is safe to send to the customer as it
 * is: fields picked by name, so nothing a shop keeps to itself (stock numbers, coupon
 * usage, fields the host added to a collection) is in it. Server code that needs the
 * documents themselves, such as an admin screen or an export, passes this option, and is
 * then responsible for what it sends on.
 */
export interface FullDocumentOptions {
  /**
   * Only the boolean `true` counts. A value read from a query string or a form is text
   * (`'true'`), so a request cannot switch this on by naming it, also when its parameters
   * are passed on as they came in.
   */
  fullDocument: true
}

/** The options of a cart or coupon helper call that returns the customer-safe result. */
export interface CustomerSafeOptions {
  fullDocument?: false
}

/**
 * Tells whether a helper was called with `fullDocument: true`. Compared with the boolean
 * itself, never by truthiness: the options of a route often come from a query string or
 * a JSON body, where `'true'`, `1` or `{}` must not turn the documents on.
 */
export const wantsFullDocument = (options: unknown): boolean =>
  typeof options === 'object' && options !== null && (options as { fullDocument?: unknown }).fullDocument === true
