'use client';

import React, { useState, useEffect } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Button } from '../../../components/ui/Button';
import { Input } from '../../../components/ui/Input';
import { Card } from '../../../components/ui/Card';
import { LoadingSpinner } from '../../../components/storefront/LoadingSpinner';
import { formatPrice } from '../../../lib/formatters';
import { MAX_QUANTITY_CAP } from '../../../lib/maxQuantity';
import type { CartView, CouponPreview } from 'payload-ecommerce';

// What the cart routes send: the cart helpers' default result. A visitor without a cart
// gets the same shape without an id.
type Cart = Omit<CartView, 'id'>;

export default function CartPage() {
  const router = useRouter();
  const [cart, setCart] = useState<Cart | null>(null);
  const [loading, setLoading] = useState(true);
  const [couponCode, setCouponCode] = useState('');
  const [appliedCoupon, setAppliedCoupon] = useState<CouponPreview | null>(null);
  const [couponError, setCouponError] = useState('');
  const [isValidatingCoupon, setIsValidatingCoupon] = useState(false);

  useEffect(() => {
    fetchCart();
  }, []);

  const fetchCart = async () => {
    try {
      setLoading(true);
      const response = await fetch('/api/cart/me');
      const data = await response.json();
      setCart(data);
    } catch (error) {
      console.error('Error fetching cart:', error);
    } finally {
      setLoading(false);
    }
  };

  const updateQuantity = async (productId: number | string, quantity: number, variant?: string) => {
    try {
      const response = await fetch('/api/cart/update', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ productId, quantity, variant }),
      });
      const data = await response.json();
      if (!response.ok) {
        // A refused change (for example more units than are in stock) leaves the cart as
        // it is; the answer then holds an error, not a cart.
        alert(data.error || 'Failed to update the cart');
        return;
      }
      setCart(data);
      // The discount was worked out for the old subtotal, so the code has to be applied again.
      setAppliedCoupon(null);
      // The item count in the navigation is rendered on the server.
      router.refresh();
    } catch (error) {
      console.error('Error updating cart:', error);
    }
  };

  const removeItem = async (productId: number | string, variant?: string) => {
    try {
      const response = await fetch('/api/cart/remove', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ productId, variant }),
      });
      const data = await response.json();
      if (!response.ok) {
        alert(data.error || 'Failed to remove the item');
        return;
      }
      setCart(data);
      // The discount was worked out for the old subtotal, so the code has to be applied again.
      setAppliedCoupon(null);
      // The item count in the navigation is rendered on the server.
      router.refresh();
    } catch (error) {
      console.error('Error removing item:', error);
    }
  };

  const validateCoupon = async () => {
    if (!couponCode.trim()) {
      setCouponError('Please enter a coupon code');
      return;
    }

    setIsValidatingCoupon(true);
    setCouponError('');

    try {
      const productIds = cart?.items.map(item => item.product.id) || [];
      const response = await fetch('/api/coupons/validate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          code: couponCode,
          cartTotal: cart?.subtotal || 0,
          productIds,
        }),
      });

      const result = await response.json();

      if (result.valid) {
        setAppliedCoupon(result);
        setCouponError('');
      } else {
        setCouponError(result.error || 'Invalid coupon code');
        setAppliedCoupon(null);
      }
    } catch (error) {
      console.error('Error validating coupon:', error);
      setCouponError('Failed to validate coupon');
    } finally {
      setIsValidatingCoupon(false);
    }
  };

  const removeCoupon = () => {
    setAppliedCoupon(null);
    setCouponCode('');
    setCouponError('');
  };

  if (loading) {
    return (
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-16">
        <LoadingSpinner size="lg" text="Loading cart..." />
      </div>
    );
  }

  if (!cart || !cart.items || cart.items.length === 0) {
    return (
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-16">
        <Card className="text-center py-16">
          <div className="mb-6">
            <svg
              className="mx-auto h-24 w-24 text-gray-400"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={1.5}
                d="M3 3h2l.4 2M7 13h10l4-8H5.4M7 13L5.4 5M7 13l-2.293 2.293c-.63.63-.184 1.707.707 1.707H17m0 0a2 2 0 100 4 2 2 0 000-4zm-8 2a2 2 0 11-4 0 2 2 0 014 0z"
              />
            </svg>
          </div>
          <h2 className="text-2xl font-bold text-gray-900 mb-4">Your cart is empty</h2>
          <p className="text-gray-600 mb-8">Start shopping to add items to your cart</p>
          <Link href="/products">
            <Button variant="primary" size="lg">
              Browse Products
            </Button>
          </Link>
        </Card>
      </div>
    );
  }

  const subtotal = cart.subtotal || 0;
  const discount = appliedCoupon?.discount || 0;
  const tax = Math.round((subtotal - discount) * 0.1 * 100) / 100;
  const shipping = appliedCoupon?.freeShipping || subtotal >= 100 ? 0 : 10;
  const total = subtotal - discount + tax + shipping;

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
      <h1 className="text-3xl font-bold text-gray-900 mb-8">Shopping Cart</h1>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
        {/* Cart Items */}
        <div className="lg:col-span-2">
          <Card>
            <div className="divide-y divide-gray-200">
              {cart.items.map((item, index) => {
                const imageUrl = item.product.image?.url || '/placeholder-product.jpg';
                // The routes that change a line identify it by product and variant name.
                const variantName = item.variant?.name;
                // The most this line can be ordered in now: its stock without what the
                // other lines take of it, and never more than the plugin's cap.
                const maxQuantity = item.maxQuantity ?? MAX_QUANTITY_CAP;
                // Below the cap the number is what is left in stock, so it is worth
                // telling. At the cap there may be 10 or 10,000, and nothing is said.
                const showsStock = item.availability !== 'unavailable' && maxQuantity < MAX_QUANTITY_CAP;

                return (
                  <div key={index} className="py-6 flex gap-6">
                    {/* Product Image */}
                    <Link href={`/products/${item.product.slug}`} className="flex-shrink-0">
                      <img
                        src={imageUrl}
                        alt={item.product.title}
                        className="w-24 h-24 object-cover rounded-md border border-gray-200"
                      />
                    </Link>

                    {/* Product Info */}
                    <div className="flex-1 min-w-0">
                      <Link href={`/products/${item.product.slug}`}>
                        <h3 className="text-lg font-semibold text-gray-900 hover:text-blue-600 mb-1">
                          {item.product.title ?? 'This product is no longer available'}
                        </h3>
                      </Link>
                      {/* A product that was archived while it sat in the cart still has the
                          title the cart line stored, so the customer can be told what to remove. */}
                      {item.availability === 'unavailable' && item.product.title && (
                        <p className="text-sm font-medium text-red-600 mb-2">
                          No longer available. Remove it to check out.
                        </p>
                      )}
                      {/* A line without a variant, stored before the plugin asked for one. It
                          cannot be ordered; the product page is where a variant is chosen. */}
                      {item.availability === 'variant_required' && (
                        <p className="text-sm font-medium text-red-600 mb-2">
                          Choose one of {(item.variantChoices ?? []).map(({ name }) => name).join(', ')} on the
                          product page, then remove this line to check out.
                        </p>
                      )}
                      {variantName && (
                        <p className="text-sm text-gray-600 mb-2">
                          <span className="font-medium">Variant:</span> {variantName}
                        </p>
                      )}
                      <p className="text-lg font-semibold text-gray-900">
                        {formatPrice(item.unitPrice)}
                      </p>
                    </div>

                    {/* Quantity and Remove */}
                    <div className="flex flex-col items-end justify-between">
                      <button
                        onClick={() => removeItem(item.product.id, variantName)}
                        className="text-red-600 hover:text-red-700 text-sm font-medium"
                      >
                        Remove
                      </button>

                      <div className="flex items-center gap-2">
                        <button
                          onClick={() =>
                            updateQuantity(item.product.id, Math.max(1, item.quantity - 1), variantName)
                          }
                          className="w-8 h-8 rounded-md border border-gray-300 flex items-center justify-center hover:bg-gray-50"
                        >
                          −
                        </button>
                        <span className="w-12 text-center font-medium">{item.quantity}</span>
                        <button
                          onClick={() =>
                            updateQuantity(item.product.id, item.quantity + 1, variantName)
                          }
                          disabled={item.quantity >= maxQuantity}
                          className="w-8 h-8 rounded-md border border-gray-300 flex items-center justify-center hover:bg-gray-50 disabled:opacity-40 disabled:hover:bg-transparent"
                        >
                          +
                        </button>
                      </div>
                      {showsStock && (
                        <p className="text-sm font-medium text-amber-700">
                          {maxQuantity > 0 ? `Only ${maxQuantity} left` : 'Sold out'}
                        </p>
                      )}

                      <p className="text-lg font-bold text-gray-900">
                        {formatPrice(item.total)}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          </Card>
        </div>

        {/* Order Summary */}
        <div className="lg:col-span-1">
          <Card className="sticky top-20">
            <h2 className="text-xl font-bold text-gray-900 mb-6">Order Summary</h2>

            {/* Coupon Code */}
            <div className="mb-6 pb-6 border-b border-gray-200">
              <label className="block text-sm font-medium text-gray-700 mb-2">
                Coupon Code
              </label>
              <div className="flex gap-2">
                <Input
                  value={couponCode}
                  onChange={(e) => setCouponCode(e.target.value)}
                  placeholder="Enter code"
                  disabled={!!appliedCoupon}
                />
                {appliedCoupon ? (
                  <Button variant="outline" onClick={removeCoupon}>
                    Remove
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    onClick={validateCoupon}
                    isLoading={isValidatingCoupon}
                  >
                    Apply
                  </Button>
                )}
              </div>
              {couponError && <p className="mt-2 text-sm text-red-600">{couponError}</p>}
              {appliedCoupon && (
                <p className="mt-2 text-sm text-green-600">
                  ✓ Coupon applied: {appliedCoupon.code}
                  {appliedCoupon.freeShipping ? ' (free shipping)' : ''}
                </p>
              )}
            </div>

            {/* Totals */}
            <div className="space-y-3 mb-6">
              <div className="flex justify-between text-gray-600">
                <span>Subtotal</span>
                <span>{formatPrice(subtotal)}</span>
              </div>
              {discount > 0 && (
                <div className="flex justify-between text-green-600 font-medium">
                  <span>Discount</span>
                  <span>-{formatPrice(discount)}</span>
                </div>
              )}
              <div className="flex justify-between text-gray-600">
                <span>Tax (10%)</span>
                <span>{formatPrice(tax)}</span>
              </div>
              <div className="flex justify-between text-gray-600">
                <span>Shipping</span>
                <span>{shipping === 0 ? 'FREE' : formatPrice(shipping)}</span>
              </div>
              {subtotal < 100 && shipping > 0 && (
                <p className="text-xs text-gray-500">
                  Add {formatPrice(100 - subtotal)} more for free shipping!
                </p>
              )}
              <div className="pt-3 border-t border-gray-200">
                <div className="flex justify-between text-lg font-bold text-gray-900">
                  <span>Total</span>
                  <span>{formatPrice(total)}</span>
                </div>
              </div>
            </div>

            {/* Checkout Button */}
            {/* The checkout page applies the coupon again from the code in its address. */}
            <Link href={appliedCoupon ? `/checkout?coupon=${encodeURIComponent(appliedCoupon.code)}` : '/checkout'}>
              <Button variant="primary" size="lg" className="w-full mb-4">
                Proceed to Checkout
              </Button>
            </Link>

            <Link href="/products">
              <Button variant="outline" className="w-full">
                Continue Shopping
              </Button>
            </Link>
          </Card>
        </div>
      </div>
    </div>
  );
}
