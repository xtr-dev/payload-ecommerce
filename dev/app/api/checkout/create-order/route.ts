import { getPayload } from 'payload';
import configPromise from '@payload-config';
import { getOrderRejection, getEcommerce } from 'payload-ecommerce';
import {NextResponse} from "next/server"
import { readCartSession } from '../../../../lib/cartSession';
import { rememberGuestOrder } from '../../../../lib/guestOrders';

export async function POST(request: Request) {
  try {
    const payload = await getPayload({ config: configPromise });
    const ecommerce = getEcommerce(payload);

    const body = await request.json();
    const { shippingAddress, billingAddress, paymentMethod, couponCode } = body;

    if (!shippingAddress || !billingAddress) {
      return NextResponse.json(
        { error: 'Shipping address and billing address are required' },
        { status: 400 }
      );
    }

    // The cart is the one of the visitor's own session cookie. Nothing in the request
    // body or headers can name another cart.
    const sessionId = readCartSession(request);

    const cart = sessionId === undefined ? null : await ecommerce.cart.getCart(undefined, sessionId);

    if (!cart) {
      return NextResponse.json(
        { error: 'Cart not found' },
        { status: 404 }
      );
    }

    // An empty cart is not answered here. createOrderFromCart tells a cart that an order
    // just emptied (the second half of a double submit) from one nobody put anything in,
    // and the two get different answers below.

    // The helper's subtotal is priced from the products as they are now. It is used here
    // only to preview the coupon and to decide the shipping cost, and is not passed to
    // createOrderFromCart: the plugin prices the lines itself.
    const subtotal = cart.subtotal;
    let validCouponCode: string | undefined;

    // Check the coupon first so that an invalid code is ignored instead of failing the
    // checkout. The plugin validates it again and applies the discount (or free shipping)
    // when the order is created with the code.
    if (couponCode) {
      const couponResult = await ecommerce.coupons.validateCoupon({
        code: couponCode,
        cartTotal: subtotal,
        productIds: cart.items.map((item) => item.product.id),
      });

      if (couponResult.valid) {
        validCouponCode = couponResult.code;
      }
    }

    // Calculate shipping cost (demo value)
    const shipping = subtotal >= 100 ? 0 : 10; // Free shipping over $100

    // Note: Tax is automatically calculated by the plugin's calculateTax hook (if configured)
    // Total is also automatically calculated in the beforeChange hook
    // Create order first (before payment)
    const order = await ecommerce.orders.createOrderFromCart({
      cartId: cart.id,
      orderData: {
        shippingAddress,
        billingAddress,
        paymentMethod: paymentMethod || 'credit_card',
        paymentStatus: 'pending',
        shipping,
        couponCode: validCouponCode,
        status: 'pending',
      },
    });

    // Create a payment using the billing plugin (test provider)
    // Amount should be in cents (use order total which includes calculated tax)
    const amountInCents = Math.round((order.total ?? 0) * 100);
    const baseUrl = process.env.NEXT_PUBLIC_SERVER_URL || 'http://localhost:3000';
    // The confirmation page only shows an order to the holder of its access token, which
    // is how a guest gets back to their order after paying.
    const returnUrl = `${baseUrl}/orders/${order.id}/confirmation?token=${order.accessToken}`;

    let payment = null;
    let redirectUrl = null;

    // Try to create payment - requires server restart after adding billing plugin
    try {
      payment = await payload.create({
        collection: 'payments',
        data: {
          provider: 'test',
          // Don't set providerId - let the billing plugin's initPayment hook generate it
          status: 'pending',
          amount: amountInCents,
          currency: 'USD',
          description: `Payment for order ${order.orderNumber}`,
          metadata: {
            orderId: order.id,
            orderNumber: order.orderNumber,
            cartId: cart.id,
            paymentMethod: paymentMethod || 'credit_card',
            returnUrl,
          },
        },
      });

      // Update order with payment ID
      await payload.update({
        collection: 'orders',
        id: order.id,
        data: {
          paymentId: payment.id.toString(),
        },
      });

      // Check if providerId exists
      if (!payment.providerId) {
        throw new Error('Payment created but providerId is missing - billing plugin may not be initialized properly');
      }

      // Redirect to custom test payment page using providerId (not database ID)
      redirectUrl = `/test-payment/${payment.providerId}?returnUrl=${encodeURIComponent(returnUrl)}`;
    } catch (error: any) {
      console.error('[Checkout] Payment creation failed:', error.message);
      // If payment fails, redirect directly to confirmation
      redirectUrl = returnUrl;
    }

    // The cart is not deleted: createOrderFromCart emptied it and left the moment of the
    // order on it, which is how a repeated request for it is recognised below.

    // Only what the checkout page needs goes to the browser. The order document itself
    // holds more than a customer should see, and its access token travels in the two
    // links, which are meant for this visitor.
    const response = NextResponse.json({
      success: true,
      orderId: order.id,
      orderNumber: order.orderNumber,
      total: order.total,
      redirectUrl,
      confirmationUrl: `/orders/${order.id}/confirmation?token=${order.accessToken}`,
      payment: payment ? {
        id: payment.id,
        status: payment.status,
        provider: payment.provider,
      } : null,
    });

    // The order history pages show a guest the orders this cookie names, and no others.
    response.headers.append(
      'Set-Cookie',
      rememberGuestOrder(request, { id: String(order.id), token: String(order.accessToken) }),
    );

    return response;
  } catch (error: any) {
    // Stock that sold out or a coupon that ran out since the cart page was shown is the
    // customer's to resolve, so it is answered with the cause instead of a server error.
    // The same goes for a form that was submitted twice: the second request is rejected
    // with `checkout_in_progress` while the first one runs and with `already_ordered`
    // once it has made the order, and no second order is created.
    const rejection = getOrderRejection(error);
    if (rejection) {
      return NextResponse.json({ error: error.message, rejection }, { status: 409 });
    }

    // The plugin's plain errors for a cart nothing can be ordered from.
    if (error?.message === 'Cart is empty or not found' || error?.message === 'Cart has expired') {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }

    console.error('Error creating order:', error);
    return NextResponse.json(
      { error: error.message || 'Failed to create order' },
      { status: 500 }
    );
  }
}
