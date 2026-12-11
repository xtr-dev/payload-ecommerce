import { NextResponse } from 'next/server';
import { getPayload } from 'payload';
import { readCartSession } from '../../../../lib/cartSession';
import configPromise from '@payload-config';
import { getOrderRejection, getEcommerce } from 'payload-ecommerce';

export async function POST(request: Request) {
  try {
    const payload = await getPayload({ config: configPromise });
    const ecommerce = getEcommerce(payload);

    const body = await request.json();
    const { productId, quantity, variant } = body;

    if (!productId || quantity === undefined) {
      return NextResponse.json(
        { error: 'Product ID and quantity are required' },
        { status: 400 }
      );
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
      await ecommerce.cart.updateCartItem({ cartId: cart.id, owner: { sessionId }, productId, quantity, variant }),
    );
  } catch (error: any) {
    // A line the plugin refuses (a quantity that is not a whole number, a variant the
    // product does not have, a product that is not for sale) is the request's mistake,
    // not the server's, so it is answered with 400 and the machine-readable reason.
    const rejection = getOrderRejection(error);
    if (rejection?.type === 'line') {
      return NextResponse.json({ error: error.message, rejection }, { status: 400 });
    }

    if (error?.message === 'Item not found in cart') {
      return NextResponse.json({ error: error.message }, { status: 404 });
    }

    console.error('Error updating cart:', error);
    return NextResponse.json(
      { error: error.message || 'Failed to update cart item' },
      { status: 500 }
    );
  }
}
