import { NextResponse } from 'next/server';
import { getPayload } from 'payload';
import { ensureCartSession } from '../../../../lib/cartSession';
import configPromise from '@payload-config';
import { resolveUnitPrice, getEcommerce } from 'payload-ecommerce';

export async function POST(request: Request) {
  try {
    const payload = await getPayload({ config: configPromise });
    const ecommerce = getEcommerce(payload);

    const body = await request.json();
    const { productId, quantity = 1, variant } = body;

    if (!productId) {
      return NextResponse.json({ error: 'Product ID is required' }, { status: 400 });
    }

    // The demo has no sign-in, so every visitor is a guest whose cart is found by the
    // random session id in their cookie. A first-time visitor gets a new id here, and the
    // cookie is set on the response below.
    const { sessionId, setCookie } = ensureCartSession(request);

    // Add item to cart using the plugin's utility
    // The plugin handles finding or creating the cart internally
    const updatedCart = await ecommerce.cart.addToCart({
      sessionId,
      productId,
      quantity,
      variant,
    });

    // Calculate and update subtotal
    const cartWithDetails = await payload.findByID({
      collection: 'carts',
      id: updatedCart.id,
      depth: 2,
    });

    let subtotal = 0;
    if (cartWithDetails.items) {
      for (const item of cartWithDetails.items) {
        const product = typeof item.product === 'object' ? item.product : null;
        if (product) {
          subtotal += resolveUnitPrice(product, item.variant) * item.quantity;
        }
      }
    }

    await payload.update({
      collection: 'carts',
      id: updatedCart.id,
      data: { subtotal },
    });

    // Refetch cart with full product details for response
    const finalCart = await payload.findByID({
      collection: 'carts',
      id: updatedCart.id,
      depth: 2,
    });

    // Recalculate subtotal to ensure it's accurate
    let finalSubtotal = 0;
    if (finalCart.items && Array.isArray(finalCart.items)) {
      for (const item of finalCart.items) {
        if (item.product && typeof item.product === 'object') {
          finalSubtotal += resolveUnitPrice(item.product, item.variant) * (item.quantity || 1);
        }
      }
    }

    const response = NextResponse.json({
      success: true,
      cart: {
        ...finalCart,
        subtotal: finalSubtotal,
      }
    });
    if (setCookie) {
      response.headers.append('Set-Cookie', setCookie);
    }

    return response;
  } catch (error: any) {
    console.error('Error adding to cart:', error);
    return NextResponse.json(
      { error: error.message || 'Failed to add item to cart' },
      { status: 500 }
    );
  }
}
