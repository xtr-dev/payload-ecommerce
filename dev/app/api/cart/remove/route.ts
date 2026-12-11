import { NextResponse } from 'next/server';
import { getPayload } from 'payload';
import { readCartSession } from '../../../../lib/cartSession';
import configPromise from '@payload-config';
import { getEcommerce } from 'payload-ecommerce';

export async function POST(request: Request) {
  try {
    const payload = await getPayload({ config: configPromise });
    const ecommerce = getEcommerce(payload);

    const body = await request.json();
    const { productId, variant } = body;

    if (!productId) {
      return NextResponse.json({ error: 'Product ID is required' }, { status: 400 });
    }

    // The cart is always the one of the visitor's own session cookie, never one named
    // in the request.
    const sessionId = readCartSession(request);
    const cart = sessionId ? await ecommerce.cart.getCart(undefined, sessionId) : null;
    if (!cart) {
      return NextResponse.json({ error: 'Cart not found' }, { status: 404 });
    }

    // The helper's default result holds picked fields only, so it goes to the browser as it is.
    return NextResponse.json(
      await ecommerce.cart.removeFromCart({ cartId: cart.id, owner: { sessionId }, productId, variant }),
    );
  } catch (error: any) {
    console.error('Error removing from cart:', error);
    return NextResponse.json(
      { error: error.message || 'Failed to remove item from cart' },
      { status: 500 }
    );
  }
}
