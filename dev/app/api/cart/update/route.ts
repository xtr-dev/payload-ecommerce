import { NextResponse } from 'next/server';
import { getPayload } from 'payload';
import { readCartSession } from '../../../../lib/cartSession';
import { toCartView } from '../../../../lib/cartView';
import configPromise from '@payload-config';
import { getOrderRejection, isSameCartLine, resolveUnitPrice } from 'payload-ecommerce';

export async function POST(request: Request) {
  try {
    const payload = await getPayload({ config: configPromise });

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
    if (!sessionId) {
      return NextResponse.json({ error: 'Cart not found' }, { status: 404 });
    }

    // Find cart
    const { docs: carts } = await payload.find({
      collection: 'carts',
      where: {
        sessionId: {
          equals: sessionId,
        },
      },
      limit: 1,
    });

    if (carts.length === 0) {
      return NextResponse.json({ error: 'Cart not found' }, { status: 404 });
    }

    const cart = carts[0];

    // Update item manually since we need to handle the product ID comparison properly
    const items = cart.items || [];
    const itemIndex = items.findIndex((item: any) => isSameCartLine(item, productId, variant));

    if (itemIndex === -1) {
      return NextResponse.json({ error: 'Item not found in cart' }, { status: 404 });
    }

    if (quantity <= 0) {
      items.splice(itemIndex, 1);
    } else {
      items[itemIndex].quantity = quantity;
    }

    // Calculate subtotal
    const cartWithDetails = await payload.findByID({
      collection: 'carts',
      id: cart.id,
      depth: 2,
    });

    let subtotal = 0;
    for (const item of items) {
      // Find the product details from the fetched cart
      const cartItem = cartWithDetails.items?.find((ci: any) => isSameCartLine(ci, item.product, item.variant));

      if (cartItem) {
        const product = typeof cartItem.product === 'object' ? cartItem.product : null;
        if (product) {
          subtotal += resolveUnitPrice(product, item.variant) * item.quantity;
        }
      }
    }

    await payload.update({
      collection: 'carts',
      id: cart.id,
      data: { items, subtotal },
    });

    // Refetch cart with full product details for response
    const finalCart = await payload.findByID({
      collection: 'carts',
      id: cart.id,
      depth: 2,
    });

    // Only the fields the storefront shows go to the browser (see toCartView).
    return NextResponse.json(toCartView(finalCart));
  } catch (error: any) {
    // A line the plugin refuses (a quantity that is not a whole number, a variant the
    // product does not have, a product that is not for sale) is the request's mistake,
    // not the server's, so it is answered with 400 and the machine-readable reason.
    const rejection = getOrderRejection(error);
    if (rejection?.type === 'line') {
      return NextResponse.json({ error: error.message, rejection }, { status: 400 });
    }

    console.error('Error updating cart:', error);
    return NextResponse.json(
      { error: error.message || 'Failed to update cart item' },
      { status: 500 }
    );
  }
}
