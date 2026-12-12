import type { Payload } from 'payload'

import { onTestFinished } from 'vitest'

import { ECOMMERCE_CUSTOM_KEY } from '../../src/lib/slugs.js'

/**
 * Makes the shop of `payload` accept a line without a variant for a product that has
 * variants, until the test that called this ends. The line is then the product itself, at
 * the product's price and from the product's stock.
 *
 * It sets the value the plugin's `allowLinesWithoutVariant` option records in the Payload
 * config, which is the only place hooks and helpers read the option from, so the test
 * runs as a shop configured with the option. dev/fractions.spec.ts covers a config that
 * sets the option itself.
 */
export const allowLinesWithoutVariant = (payload: Payload): void => {
  const recorded = payload.config.custom[ECOMMERCE_CUSTOM_KEY] as { allowLinesWithoutVariant: boolean }
  const before = recorded.allowLinesWithoutVariant

  recorded.allowLinesWithoutVariant = true
  onTestFinished(() => {
    recorded.allowLinesWithoutVariant = before
  })
}

/**
 * Runs `write` as a shop that accepts a line without a variant, and refuses such lines
 * again afterwards. This is how a test stores the cart a shop holds from before the
 * plugin refused those lines: the cart is saved through the collection, hooks included,
 * so it is the document an older release would have stored.
 */
export const withLinesWithoutVariant = async <T>(payload: Payload, write: () => Promise<T>): Promise<T> => {
  const recorded = payload.config.custom[ECOMMERCE_CUSTOM_KEY] as { allowLinesWithoutVariant: boolean }
  const before = recorded.allowLinesWithoutVariant

  recorded.allowLinesWithoutVariant = true
  try {
    return await write()
  } finally {
    recorded.allowLinesWithoutVariant = before
  }
}
