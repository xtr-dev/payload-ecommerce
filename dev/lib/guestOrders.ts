/**
 * Name of the cookie that remembers the orders a guest placed from this browser. The demo
 * has no sign-in, so this cookie is the only thing that makes an order "theirs": the order
 * history pages show the orders named in it and no others.
 */
export const GUEST_ORDERS_COOKIE = 'guest-orders';

/** How long a visitor's browser keeps the cookie, in seconds. */
const GUEST_ORDERS_MAX_AGE = 90 * 24 * 60 * 60;

/** The newest orders kept in the cookie; older ones drop off so the cookie stays small. */
const GUEST_ORDERS_LIMIT = 20;

/**
 * One remembered order: its id and its access token. The token is what opens the order
 * (see `orders.getOrderByToken`), so an id somebody writes into the cookie by hand opens
 * nothing without the token that belongs to it.
 */
export interface GuestOrderRef {
  id: string;
  token: string;
}

/** Ids and tokens are stored as `id:token` pairs joined with `|`; neither contains those. */
const REF_PATTERN = /^[\w-]+:[\w-]+$/;

/** Reads the remembered orders from the cookie's value, newest first. */
export const parseGuestOrders = (value: null | string | undefined): GuestOrderRef[] => {
  if (typeof value !== 'string' || value === '') {
    return [];
  }

  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // A value that is not valid percent-encoding is read as it is.
  }

  return decoded
    .split('|')
    .filter((part) => REF_PATTERN.test(part))
    .slice(0, GUEST_ORDERS_LIMIT)
    .map((part) => {
      const separator = part.indexOf(':');
      return { id: part.slice(0, separator), token: part.slice(separator + 1) };
    });
};

/** Reads the remembered orders from a request's Cookie header. */
export const readGuestOrders = (request: Request): GuestOrderRef[] => {
  const header = request.headers.get('cookie') ?? '';

  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator !== -1 && part.slice(0, separator).trim() === GUEST_ORDERS_COOKIE) {
      return parseGuestOrders(part.slice(separator + 1).trim());
    }
  }

  return [];
};

/**
 * Returns the `Set-Cookie` header value that adds `order` to the orders this browser
 * remembers. The cookie is `httpOnly`: it holds access tokens, which page scripts have no
 * need to read.
 */
export const rememberGuestOrder = (request: Request, order: GuestOrderRef): string => {
  const refs = [order, ...readGuestOrders(request).filter((ref) => ref.id !== order.id)].slice(
    0,
    GUEST_ORDERS_LIMIT,
  );
  const value = encodeURIComponent(refs.map((ref) => `${ref.id}:${ref.token}`).join('|'));
  // `Secure` is left off outside production so the demo works on http://localhost.
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';

  return `${GUEST_ORDERS_COOKIE}=${value}; Path=/; Max-Age=${GUEST_ORDERS_MAX_AGE}; HttpOnly; SameSite=Lax${secure}`;
};
