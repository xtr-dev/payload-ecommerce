import { NextResponse } from 'next/server';
import { getPayload } from 'payload';
import { ensureCartSession } from '../../../../lib/cartSession';
import configPromise from '@payload-config';
import { getOrderRejection, getEcommerce } from 'payload-ecommerce';

export async function POST(request: Request) {
  try {
    const payload = await getPayload({ config: configPromise });
    const ecommerce = getEcommerce(payload);

    const body = await request.json();
    const { productId, quantity = 1, variant } = body;

    if (!productId) {
      return NextResponse.json({ error: 'Product ID is required' }, { status: 400 });
    }

    // The plugin accepts a line without a variant for a product that has variants, and
    // prices it at the product's own price. This shop sells such a product only as one of
    // its variants, so the route asks for the choice; the names let a client offer it.
    if (variant === undefined || variant === null || variant === '') {
      // getProduct throws for an id no product on sale has. That case is left to
      // addToCart below, which refuses the line with its own reason.
      const product = await ecommerce.products.getProduct(productId).catch(() => null);
      const variantNames = (product?.variants ?? []).map(({ name }) => name);
      if (variantNames.length > 0) {
        return NextResponse.json(
          { error: 'Choose a variant of this product', code: 'variant_required', variants: variantNames },
          { status: 400 }
        );
      }
    }

    // The demo has no sign-in, so every visitor is a guest whose cart is found by the
    // random session id in their cookie. A first-time visitor gets a new id here, and the
    // cookie is set on the response below.
    const { sessionId, setCookie } = ensureCartSession(request);

    // The helper finds or creates the cart, and its default result holds picked fields
    // only, so it goes to the browser as it is. No options from the request are passed
    // on: `fullDocument` is for server code that keeps the documents to itself.
    const cart = await ecommerce.cart.addToCart({
      sessionId,
      productId,
      quantity,
      variant,
    });

    const response = NextResponse.json({ success: true, cart });
    if (setCookie) {
      response.headers.append('Set-Cookie', setCookie);
    }

    return response;
  } catch (error: any) {
    // A line the plugin refuses (a quantity that is not a whole number, a variant the
    // product does not have, a product that is not for sale) is the request's mistake,
    // not the server's, so it is answered with 400 and the machine-readable reason.
    const rejection = getOrderRejection(error);
    if (rejection?.type === 'line') {
      return NextResponse.json({ error: error.message, rejection }, { status: 400 });
    }

    console.error('Error adding to cart:', error);
    return NextResponse.json(
      { error: error.message || 'Failed to add item to cart' },
      { status: 500 }
    );
  }
}
