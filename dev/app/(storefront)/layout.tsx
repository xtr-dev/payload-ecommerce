import React from 'react';
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { getPayload } from 'payload';
import configPromise from '@payload-config';
import { Navigation } from '../../components/storefront/Navigation';
import { Footer } from '../../components/storefront/Footer';
import { CART_SESSION_COOKIE, toCartSessionId } from '../../lib/cartSession';
// Tailwind (with its CSS reset) is imported here and not in a layout shared with
// app/(payload): the reset overrides Payload's admin styles when it loads on /admin.
import '../globals.css';
import '../../styles/storefront.css';

export const metadata: Metadata = {
  title: 'ShopDemo - Ecommerce Store',
  description: 'A demo ecommerce store built with Payload CMS and Next.js',
};

/**
 * Root layout of the storefront routes. The app has no app/layout.tsx: this route group and
 * app/(payload) each render their own <html>, so neither one's styles reach the other.
 */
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
    <html lang="en">
      <body>
        <div className="min-h-screen flex flex-col">
          <Navigation cartItemCount={cartItemCount} />
          <main className="flex-grow">{children}</main>
          <Footer />
        </div>
      </body>
    </html>
  );
}
