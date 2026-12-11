import type { Payload } from 'payload'

import { devUser } from './helpers/credentials.js'
import { plainTextToLexical } from './lib/richText.js'
import { seedDatabase } from './seed-data/index.js'

export const seed = async (payload: Payload) => {
  const { totalDocs } = await payload.count({
    collection: 'users',
    where: {
      email: {
        equals: devUser.email,
      },
    },
  })

  if (!totalDocs) {
    await payload.create({
      collection: 'users',
      data: devUser,
    })
  }

  // Seed ecommerce data
  const { totalDocs: productCount } = await payload.count({
    collection: 'products',
  })

  if (productCount === 0) {
    await seedDatabase(payload)
  } else {
    await repairPlainTextDescriptions(payload)
  }
}

/**
 * Earlier versions of this seed stored a plain string in the products' rich-text
 * Description field, which the admin's Lexical editor cannot open. A demo database seeded
 * back then keeps those strings, so they are rewritten as Lexical documents on start.
 */
const repairPlainTextDescriptions = async (payload: Payload) => {
  const { docs } = await payload.find({
    collection: 'products',
    depth: 0,
    pagination: false,
    select: { description: true },
  })

  for (const product of docs) {
    const description: unknown = product.description

    if (typeof description === 'string') {
      await payload.update({
        id: product.id,
        collection: 'products',
        data: { description: plainTextToLexical(description) },
      })
    }
  }
}
