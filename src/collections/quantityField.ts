import type { Field } from 'payload'

/**
 * The `quantity` field of a cart or order line.
 *
 * The field itself only holds the floor that also applies when the plugin runs with
 * `disabled: true`: at least 1, or above 0 when the shop sells fractions. The full rule
 * (a whole number, or at most six decimals) is applied by the carts and orders hooks and
 * not here, because a field validation runs for every stored line on every save. A cart
 * or order that was stored with a quantity the rule no longer accepts could then not be
 * saved at all, not even to remove that line or to cancel the order. The hooks check the
 * lines a save adds or changes and leave the stored ones to the checkout.
 */
export const quantityField = (allowFractionalQuantities: boolean): Field =>
  allowFractionalQuantities
    ? {
        name: 'quantity',
        type: 'number',
        admin: { description: 'A number above 0 with at most six decimals.' },
        required: true,
        validate: (value: unknown) =>
          (typeof value === 'number' && Number.isFinite(value) && value > 0) ||
          'Quantity has to be a number above 0',
      }
    : {
        name: 'quantity',
        type: 'number',
        admin: { description: 'A whole number of at least 1.', step: 1 },
        min: 1,
        required: true,
      }
