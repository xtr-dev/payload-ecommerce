import type { Payload } from 'payload'

import { randomBytes } from 'node:crypto'
import { BasePayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import type { MoneyUnitsHost } from './payload.moneyUnitsHosts.config.js'

import { convertMoneyToCents } from '../src/index.js'
import { buildMoneyUnitsHostConfig } from './payload.moneyUnitsHosts.config.js'

/**
 * `convertMoneyToCents` and the startup warning on hosts that store money outside the
 * plain fields of a collection: in the versions of products with drafts, and per locale in
 * localized fields and arrays. The old documents are written through the database adapter,
 * as an older version of the plugin stored them.
 */

const address = { address1: '1 Main Street', city: 'Amsterdam', country: 'NL', firstName: 'Test', lastName: 'Customer' }

const now = () => new Date().toISOString()

/** An array row id, which a write through the adapter has to bring itself. */
const row = <T extends Record<string, unknown>>(data: T) => ({ id: randomBytes(12).toString('hex'), ...data })

/** Starts Payload for one of the hosts and closes its database when the tests are done. */
const usePayload = (host: MoneyUnitsHost): (() => Payload) => {
  let payload: Payload

  beforeAll(async () => {
    // Not `getPayload`, which keeps one instance per process on older Payload versions.
    payload = await new BasePayload().init({ config: buildMoneyUnitsHostConfig(host) })
    // On MongoDB, Payload 3.37 creates a versions collection and its indexes in the
    // background at first use, which aborts a transaction that writes a version then.
    const versions = (payload.db as { versions?: Record<string, { ensureIndexes?: () => Promise<void> }> }).versions
    await versions?.products?.ensureIndexes?.()
    await versions?.coupons?.ensureIndexes?.()
  })

  afterAll(async () => {
    if (typeof payload?.db.destroy === 'function') {
      await payload.db.destroy()
    }
  })

  return () => payload
}

describe('a host with drafts on products', () => {
  const getPayload = usePayload('drafts')

  /** A published product with one version, both in major units, as an older version stored them. */
  const storeOldProduct = async (slug: string, price: number) => {
    const payload = getPayload()
    const data = { _status: 'published', createdAt: now(), price, slug, status: 'active', title: slug, updatedAt: now() }
    const product = await payload.db.create({ collection: 'products', data })
    await payload.db.createVersion({
      autosave: false,
      collectionSlug: 'products',
      createdAt: data.createdAt,
      parent: product.id,
      updatedAt: data.updatedAt,
      versionData: data,
    })
    return product
  }

  const latestVersion = async (id: number | string) => {
    const { docs } = await getPayload().db.findVersions({
      collection: 'products',
      limit: 1,
      sort: '-updatedAt',
      where: { parent: { equals: id } },
    })
    return docs[0]?.version as Record<string, any>
  }

  test('converts the versions too, so a publish afterwards keeps the price in cents', async () => {
    const payload = getPayload()
    const fractional = await storeOldProduct('drafted-mug', 19.99)
    const whole = await storeOldProduct('drafted-bowl', 18)

    const result = await convertMoneyToCents(payload)
    expect(result.converted).toBe(true)

    expect((await latestVersion(fractional.id)).price).toBe(1999)
    expect((await latestVersion(whole.id)).price).toBe(1800)

    // A publish reads the document from its latest version. A title-only edit must not
    // bring back the major-unit price that the version held.
    const published = await payload.update({ collection: 'products', data: { _status: 'published', title: 'Renamed bowl' }, id: whole.id })
    expect(published.price).toBe(1800)
    expect((await payload.findByID({ collection: 'products', depth: 0, id: whole.id })).price).toBe(1800)
    // A fractional version no longer blocks the publish either.
    await expect(
      payload.update({ collection: 'products', data: { _status: 'published', title: 'Renamed mug' }, id: fractional.id }),
    ).resolves.toMatchObject({ price: 1999 })
  })

  test('a fraction in a version alone is found: the database is not taken for converted', async () => {
    const payload = getPayload()
    const product = await payload.create({ collection: 'products', data: { _status: 'published', price: 500, slug: 'new', status: 'active', title: 'New' } as any })
    const version = await latestVersion(product.id)
    const { docs } = await payload.db.findVersions({ collection: 'products', limit: 1, sort: '-updatedAt', where: { parent: { equals: product.id } } })
    await payload.db.updateVersion({ collection: 'products', id: docs[0].id, versionData: { ...docs[0], version: { ...version, price: 4.5 } } as any })

    const result = await convertMoneyToCents(payload)
    expect(result.converted).toBe(true)
    expect((await latestVersion(product.id)).price).toBe(450)
  })

  test('every batch of versions is read: a fraction in a later batch is found and converted', async () => {
    const payload = getPayload()
    const product = await payload.create({ collection: 'products', data: { _status: 'published', price: 500, slug: 'many', status: 'active', title: 'Many' } as any })
    for (const title of ['Two', 'Three']) {
      await payload.update({ collection: 'products', data: { _status: 'published', title }, id: product.id })
    }
    const { docs } = await payload.db.findVersions({ collection: 'products', limit: 1, sort: '-id', where: { parent: { equals: product.id } } })
    await payload.db.updateVersion({ collection: 'products', id: docs[0].id, versionData: { ...docs[0], version: { ...docs[0].version, price: 18.5 } } as any })

    const result = await convertMoneyToCents(payload, { batchSize: 1 })
    expect(result.converted).toBe(true)
    const { docs: after } = await payload.db.findVersions({ collection: 'products', limit: 1, where: { id: { equals: docs[0].id } } })
    expect((after[0].version as Record<string, any>).price).toBe(1850)
  })

  test('the coupon type rule reads the draft that previousValue came from, not the published coupon', async () => {
    const payload = getPayload()
    const coupon = await payload.create({ collection: 'coupons', data: { _status: 'published', code: 'DRAFTED', type: 'fixed', value: 1000 } as any })
    await payload.update({ collection: 'coupons', data: { type: 'percentage', value: 12.5 }, draft: true, id: coupon.id })
    await expect(
      payload.update({ collection: 'coupons', data: { _status: 'published', type: 'fixed' } as any, id: coupon.id }),
    ).rejects.toThrow(/field is invalid: Value$/)
  })

  // On Postgres the drafts' `_status` column gets Payload's enum `enum_coupons_status`, so
  // the coupon's own `status` field has to name its enum differently for saves to work.
  test('coupons with drafts keep their own status apart from the draft status', async () => {
    const payload = getPayload()
    const coupon = await payload.create({
      collection: 'coupons',
      data: { _status: 'draft', code: 'STATUSDRAFT', status: 'inactive', type: 'fixed', value: 500 } as any,
      draft: true,
    })
    const published = await payload.update({
      collection: 'coupons',
      data: { _status: 'published', status: 'expired' } as any,
      id: coupon.id,
    })
    expect(published).toMatchObject({ _status: 'published', status: 'expired' })
    const { docs } = await payload.findVersions({ collection: 'coupons', sort: '-updatedAt', where: { parent: { equals: coupon.id } } })
    expect(docs.map((doc) => [doc.version._status, doc.version.status])).toEqual([
      ['published', 'expired'],
      ['draft', 'inactive'],
    ])
  })
})

describe('a host with localized money fields', () => {
  const getPayload = usePayload('localized')
  let ids: Record<string, number | string>

  beforeAll(async () => {
    const payload = getPayload()
    const product = await payload.db.create({
      collection: 'products',
      data: {
        compareAtPrice: 30,
        createdAt: now(),
        price: { en: 18, nl: 20.5 },
        slug: 'localized-mug',
        status: 'active',
        title: 'Localized mug',
        updatedAt: now(),
        variants: { en: [row({ name: 'Large', price: 22.25 })], nl: [row({ name: 'Groot', price: 24 })] },
      },
    })
    const order = await payload.db.create({
      collection: 'orders',
      data: {
        createdAt: now(),
        items: [row({ price: { en: 18, nl: 20.5 }, product: product.id, quantity: 1, total: 18 })],
        orderNumber: 'LOC-1',
        paymentStatus: 'pending',
        shippingAddress: address,
        status: 'pending',
        subtotal: 18,
        total: 18,
        updatedAt: now(),
      },
    })
    ids = { order: order.id, product: product.id }
  })

  test('the startup warning counts a fraction in one locale', async () => {
    const payload = getPayload()
    const warn = vi.spyOn(payload.logger, 'warn')
    try {
      await payload.config.onInit?.(payload)
      const messages = warn.mock.calls.map((call) => String(call[0])).filter((message) => message.includes('convertMoneyToCents'))
      expect(messages).toEqual([expect.stringMatching(/^@xtr-dev\/payload-ecommerce: 2 stored products or orders/)])
    } finally {
      warn.mockRestore()
    }
  })

  test('every locale of a localized field and array is converted', async () => {
    const payload = getPayload()
    const result = await convertMoneyToCents(payload)
    expect(result).toMatchObject({ converted: true, updated: 2 })

    const product = await payload.findByID({ collection: 'products', depth: 0, id: ids.product, locale: 'all' })
    expect(product).toMatchObject({
      compareAtPrice: 3000,
      price: { en: 1800, nl: 2050 },
      variants: { en: [{ name: 'Large', price: 2225 }], nl: [{ name: 'Groot', price: 2400 }] },
    })
    const order = await payload.findByID({ collection: 'orders', depth: 0, id: ids.order, locale: 'all' })
    expect(order).toMatchObject({ items: [{ price: { en: 1800, nl: 2050 }, total: 1800 }], subtotal: 1800, total: 1800 })

    // Nothing with a fraction is left, so a second run changes nothing.
    expect(await convertMoneyToCents(payload)).toMatchObject({ converted: false, updated: 0 })
  })
})
