import { randomUUID } from 'crypto';

/**
 * Name of the cookie that holds a guest's cart session id. The id is the only key to a
 * guest cart, so it is a random UUID the server generates, kept in an `httpOnly` cookie
 * that page scripts cannot read.
 */
export const CART_SESSION_COOKIE = 'cart-session';

/** How long a visitor's browser keeps the cookie: the lifetime of a cart, in seconds. */
const CART_SESSION_MAX_AGE = 30 * 24 * 60 * 60;

/**
 * The shape of the ids `randomUUID` generates. A cookie with any other value is ignored,
 * so a visitor cannot pick a short or well-known session id and share a cart with
 * whoever else picks the same one.
 */
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Returns `value` when it has the shape of a generated session id. */
export const toCartSessionId = (value: null | string | undefined): string | undefined =>
  typeof value === 'string' && SESSION_ID_PATTERN.test(value) ? value : undefined;

/**
 * Reads the visitor's cart session id from the request's cookies. Returns `undefined` for
 * a visitor who has no cart yet: routes that only read or change an existing cart answer
 * as for an empty cart then, without creating a session.
 */
export const readCartSession = (request: Request): string | undefined => {
  const header = request.headers.get('cookie') ?? '';

  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator !== -1 && part.slice(0, separator).trim() === CART_SESSION_COOKIE) {
      return toCartSessionId(part.slice(separator + 1).trim());
    }
  }

  return undefined;
};

/**
 * Returns the visitor's cart session id, generating one for a first visit. `setCookie` is
 * the `Set-Cookie` header value to send with the response when the id is new, and
 * `undefined` when the visitor already had one.
 */
export const ensureCartSession = (request: Request): { sessionId: string; setCookie?: string } => {
  const existing = readCartSession(request);
  if (existing) {
    return { sessionId: existing };
  }

  const sessionId = randomUUID();
  // `Secure` is left off outside production so the demo works on http://localhost.
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';

  return {
    sessionId,
    setCookie: `${CART_SESSION_COOKIE}=${sessionId}; Path=/; Max-Age=${CART_SESSION_MAX_AGE}; HttpOnly; SameSite=Lax${secure}`,
  };
};
