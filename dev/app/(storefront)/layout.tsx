import React from 'react';
import { cookies } from 'next/headers';
import { getPayload } from 'payload';
import configPromise from '@payload-config';
import { Navigation } from '../../components/storefront/Navigation';
import { Footer } from '../../components/storefront/Footer';
import { CART_SESSION_COOKIE, toCartSessionId } from '../../lib/cartSession';
import '../../styles/storefront.css';

export default async function StorefrontLayout({ children }: { children: React.ReactNode }) {
  const payload = await getPayload({ config: configPromise });

  // The visitor's own cart session, set by the add-to-cart route. Without it the visitor
  // has no cart and the count stays 0.
  const sessionId = toCartSessionId((await cookies()).get(CART_SESSION_COOKIE)?.value);

  // Fetch cart for this session
  let cartItemCount = 0;
  try {
    const { docs: carts } = sessionId === undefined ? { docs: [] } : await payload.find({
      collection: 'carts',
      where: {
        sessionId: {
          equals: sessionId,
        },
      },
      limit: 1,
    });

    if (carts.length > 0) {
      const cart = carts[0];
      // Calculate total number of items in cart
      cartItemCount = (cart.items || []).reduce((sum: number, item: any) => sum + (item.quantity || 0), 0);
    }
  } catch (error) {
    console.error('Error fetching cart:', error);
  }

  return (
    <div className="min-h-screen flex flex-col">
      <Navigation cartItemCount={cartItemCount} />
      <main className="flex-grow">{children}</main>
      <Footer />
    </div>
  );
}
