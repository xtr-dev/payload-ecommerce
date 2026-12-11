import { NextResponse } from 'next/server';
import { getPayload } from 'payload';
import { readCartSession } from '../../../../lib/cartSession';
import configPromise from '@payload-config';
import { toCartView } from '../../../../lib/cartView';

export async function GET(request: Request) {
  try {
    const payload = await getPayload({ config: configPromise });

    // A visitor without a session cookie has never added anything, so there is no cart
    // to look for.
    const sessionId = readCartSession(request);
    if (!sessionId) {
      return NextResponse.json({ items: [], subtotal: 0 });
    }

    // Find cart for this session
    const { docs: carts } = await payload.find({
      collection: 'carts',
      where: {
        sessionId: {
          equals: sessionId,
        },
      },
      limit: 1,
      depth: 2, // Populate product and variant details
    });

    if (carts.length === 0) {
      // Return empty cart structure
      return NextResponse.json({
        items: [],
        subtotal: 0,
      });
    }

    // Only the fields the cart and checkout pages show go to the browser (see toCartView).
    return NextResponse.json(toCartView(carts[0]));
  } catch (error: any) {
    console.error('Error fetching cart:', error);
    return NextResponse.json(
      { error: error.message || 'Failed to fetch cart' },
      { status: 500 }
    );
  }
}
