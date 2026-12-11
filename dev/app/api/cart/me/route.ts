import { NextResponse } from 'next/server';
import { getPayload } from 'payload';
import { readCartSession } from '../../../../lib/cartSession';
import configPromise from '@payload-config';
import { getEcommerce } from 'payload-ecommerce';

export async function GET(request: Request) {
  try {
    const payload = await getPayload({ config: configPromise });

    // A visitor without a session cookie has never added anything, so there is no cart
    // to look for.
    const sessionId = readCartSession(request);
    const cart = sessionId ? await getEcommerce(payload).cart.getCart(undefined, sessionId) : null;

    // The helper's default result holds picked fields only (no session id, no stock
    // numbers, no product documents), so it goes to the browser as it is.
    return NextResponse.json(cart ?? { items: [], subtotal: 0 });
  } catch (error: any) {
    console.error('Error fetching cart:', error);
    return NextResponse.json(
      { error: error.message || 'Failed to fetch cart' },
      { status: 500 }
    );
  }
}
