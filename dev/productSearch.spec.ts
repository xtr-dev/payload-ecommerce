import type { Field, JsonObject, Payload } from 'payload'

import { BasePayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import { getEcommerce, payloadEcommerce } from '../src/index.js'
import { assertProductSearchFields, resolveProductSearchFields } from '../src/lib/productSearch.js'
import { buildProductSearchConfig } from './payload.productSearch.config.js'

/**
 * What `getProducts({ search })` looks in and how it matches: the `productSearchFields`
 * option of a host that added text fields to products (payload.productSearch.config.ts),
 * and the characters `%`, `_` and `\`, which the SQL databases treat as part of a pattern.
 * The search of the default collection is covered in dev/int.spec.ts ("product helpers").
 */

const titles = (result: { docs: JsonObject[] }): string[] => result.docs.map((doc) => String(doc.title)).sort()

describe('getProducts({ search }) with productSearchFields', () => {
  let payload: Payload

  beforeAll(async () => {
    // Not `getPayload`, which keeps one instance per process on older Payload versions.
    payload = await new BasePayload().init({ config: buildProductSearchConfig() })

    const products: Array<Record<string, unknown>> = [
      { summary: 'A deep bowl for porridge, soup or noodles', title: 'Breakfast bowl' },
      { careNotes: 'Fires to 1240 °C.\nKeep the bag closed.', title: 'Stoneware clay' },
      { supplierNote: 'Bought from the porridge works', title: 'Serving plate' },
      { title: '100% cotton towel' },
      { sku: 'A_B-1', title: 'Underscore SKU' },
      { sku: 'AXB-1', title: 'Letter SKU' },
      { summary: 'Save 5% today', title: 'Discounted mug' },
      { careNotes: 'wash_cold only', title: 'Linen apron' },
      { description: 'Glazed 50_50 with ash', title: 'Ash vase' },
      { title: 'Back\\slash jar' },
      { status: 'draft', summary: 'A 100% secret porridge pot', title: 'Unreleased pot' },
    ]
    for (const product of products) {
      await payload.create({ collection: 'products', data: { price: 10, status: 'active', ...product } as any })
    }
  })

  afterAll(async () => {
    if (typeof payload?.db.destroy === 'function') {
      await payload.db.destroy()
    }
  })

  const search = async (text: string, params: Record<string, unknown> = {}) =>
    titles(await getEcommerce(payload).products.getProducts({ limit: 100, search: text, ...params }))

  test('a word of a named text or textarea field finds the product, ignoring case', async () => {
    expect(await search('porridge')).toEqual(['Breakfast bowl'])
    expect(await search('PORRIDGE, soup')).toEqual(['Breakfast bowl'])
    expect(await search('1240')).toEqual(['Stoneware clay'])
    expect(await search('keep the bag')).toEqual(['Stoneware clay'])
  })

  test('title, SKU and description are still searched, and a field that is not named is not', async () => {
    expect(await search('breakfast')).toEqual(['Breakfast bowl'])
    expect(await search('axb-1')).toEqual(['Letter SKU'])
    expect(await search('with ash')).toEqual(['Ash vase'])
    expect(await search('porridge works')).toEqual([])
  })

  test('the extra fields do not widen the other filters: drafts stay out', async () => {
    expect(await search('secret porridge')).toEqual([])
    expect(await search('secret porridge', { allowAnyStatus: true, status: 'draft' })).toEqual(['Unreleased pot'])
  })

  test('% finds the products that contain a percent sign, in any searched field, not every product', async () => {
    expect(await search('%')).toEqual(['100% cotton towel', 'Discounted mug'])
    expect(await search('5%')).toEqual(['Discounted mug'])
    expect(await search('5% TODAY')).toEqual(['Discounted mug'])
    expect(await search('100%')).toEqual(['100% cotton towel'])
    expect(await search('1%0')).toEqual([])
    expect(await search('%%')).toEqual([])
  })

  test('_ finds the products that contain an underscore, not every product', async () => {
    expect(await search('_')).toEqual(['Ash vase', 'Linen apron', 'Underscore SKU'])
    // With `_` as a wildcard this would also find the SKU AXB-1.
    expect(await search('a_b')).toEqual(['Underscore SKU'])
    expect(await search('WASH_cold')).toEqual(['Linen apron'])
    expect(await search('50_50')).toEqual(['Ash vase'])
  })

  test('a backslash is searched as a backslash', async () => {
    expect(await search('\\')).toEqual(['Back\\slash jar'])
    expect(await search('back\\slash')).toEqual(['Back\\slash jar'])
    expect(await search('\\%')).toEqual([])
  })

  test('a search with a wildcard character is paged and counted like any other', async () => {
    const { products } = getEcommerce(payload)
    const first = await products.getProducts({ limit: 2, page: 1, search: '_' })
    const second = await products.getProducts({ limit: 2, page: 2, search: '_' })

    expect(first.totalDocs).toBe(3)
    expect(first.docs).toHaveLength(2)
    expect(second.docs).toHaveLength(1)
    expect(titles({ docs: [...first.docs, ...second.docs] })).toEqual(['Ash vase', 'Linen apron', 'Underscore SKU'])

    const none = await products.getProducts({ search: '%%' })
    expect(none.totalDocs).toBe(0)
    expect(none.docs).toEqual([])
  })

  test('a visitor, read with the access rules of the collection, gets the same results', async () => {
    const visitor = getEcommerce(payload, { overrideAccess: false }).products

    expect(titles(await visitor.getProducts({ search: 'porridge' }))).toEqual(['Breakfast bowl'])
    expect(titles(await visitor.getProducts({ search: '%' }))).toEqual(['100% cotton towel', 'Discounted mug'])
  })
})

describe('the productSearchFields option is checked', () => {
  const build = (options: Parameters<typeof payloadEcommerce>[0]) =>
    payloadEcommerce(options)({ collections: [] } as any)

  test.each([
    ['a string', 'summary', /productSearchFields is "summary", but it has to be a list of field names/],
    ['an empty name', [''], /productSearchFields contains ""/],
    ['a name with spaces around it', [' summary'], /productSearchFields contains " summary"/],
    ['a path into a group', ['specs.material'], /productSearchFields contains "specs.material".*inside a group/],
    ['something that is not a name', [42], /productSearchFields contains 42/],
  ])('%s is refused when the config is built', (_label, option, message) => {
    expect(() => build({ productSearchFields: option as any })).toThrow(message)
  })

  test('no option, an empty list and repeated names are accepted', () => {
    expect(resolveProductSearchFields(undefined)).toEqual([])
    expect(resolveProductSearchFields([])).toEqual([])
    expect(resolveProductSearchFields(['summary', 'summary', 'title'])).toEqual(['summary', 'title'])
  })

  const fields: Field[] = [
    { name: 'title', type: 'text' },
    { name: 'description', type: 'richText' },
    { name: 'price', type: 'number' },
    { name: 'tags', type: 'text', hasMany: true },
    { name: 'computed', type: 'text', virtual: true },
    { name: 'specs', type: 'group', fields: [{ name: 'material', type: 'text' }] },
    { type: 'row', fields: [{ name: 'summary', type: 'text' }] },
    {
      type: 'tabs',
      tabs: [
        { fields: [{ name: 'careNotes', type: 'textarea' }], label: 'Care' },
        { name: 'seo', fields: [{ name: 'keywords', type: 'text' }], label: 'SEO' },
      ],
    },
  ]

  test('text and textarea fields are accepted, also inside a row, a collapsible or a tab without a name', () => {
    expect(() => assertProductSearchFields('products', fields, ['title', 'summary', 'careNotes'])).not.toThrow()
  })

  test('a name that no field has is refused with the fields that can be named', () => {
    expect(() => assertProductSearchFields('wares', fields, ['sumary'])).toThrow(
      /@xtr-dev\/payload-ecommerce: productSearchFields names "sumary", but collection "wares" has no top-level field with that name\. Its text and textarea fields are: title, summary, careNotes\./,
    )
  })

  test.each([
    ['description', /is a rich text field.*Keep its text in a text field.*"descriptionText"/],
    ['price', /is a number field, and only text and textarea fields can be searched/],
    ['tags', /holds several values \(hasMany\)/],
    ['computed', /is a virtual field/],
    ['specs', /is a group field/],
    // Fields inside a group or a named tab are not top-level fields.
    ['material', /has no top-level field with that name/],
    ['keywords', /has no top-level field with that name/],
  ])('"%s" is refused', (name, message) => {
    expect(() => assertProductSearchFields('products', fields, [name])).toThrow(message)
  })

  // The check runs on the collection as Payload runs it, so it also sees a field that a
  // plugin listed after this one added, and it works for a renamed collection.
  test.each([[false], [true]])(
    'startup is refused for a name the products collection lacks (disabled: %s), before the host onInit runs',
    async (disabled) => {
      const hostOnInit = vi.fn(async () => undefined)
      const built = payloadEcommerce({ collections: { products: 'wares' }, disabled, productSearchFields: ['sumary'] })({
        collections: [],
        onInit: hostOnInit,
      } as any)
      const instance = (productFields: Field[]) => ({
        collections: { wares: { config: { fields: productFields } } },
        db: { name: 'sqlite', beginTransaction: async () => 'transaction', rollbackTransaction: async () => undefined },
        logger: { debug: vi.fn(), warn: vi.fn() },
      })

      await expect(built.onInit?.(instance(fields) as any)).rejects.toThrow(
        /productSearchFields names "sumary", but collection "wares" has no top-level field/,
      )
      expect(hostOnInit).not.toHaveBeenCalled()

      await built.onInit?.(instance([...fields, { name: 'sumary', type: 'text' }]) as any)
      expect(hostOnInit).toHaveBeenCalledTimes(1)
    },
  )
})
