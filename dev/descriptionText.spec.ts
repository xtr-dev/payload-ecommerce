import type { JsonObject, Payload } from 'payload'

import { BasePayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { backfillProductDescriptionText, getEcommerce, PRODUCT_DESCRIPTION_TEXT_FIELD } from '../src/index.js'
import { richTextToPlainText } from '../src/lib/descriptionText.js'
import { adapterKeepsUpdatedAt, forgetDescriptionText } from './helpers/descriptionText.js'
import { plainTextToLexical } from './lib/richText.js'
import {
  buildDescriptionTextConfig,
  type DescriptionTextHost,
  hostHookRuns,
} from './payload.descriptionText.config.js'

/**
 * The plain-text copy of a product's description (`descriptionText`): how the text is
 * taken out of a rich text value, and how the copy, the search and the backfill behave
 * for hosts that changed the products collection (see payload.descriptionText.config.ts).
 * The default collection is covered in dev/int.spec.ts ("product helpers").
 */

const textNode = (text: string) => ({ type: 'text', detail: 0, format: 0, mode: 'normal', style: '', text, version: 1 })
const element = (type: string, children: unknown[], extra: Record<string, unknown> = {}) => ({
  type,
  children,
  direction: 'ltr',
  format: '',
  indent: 0,
  version: 1,
  ...extra,
})
const lexical = (...children: unknown[]) => ({ root: element('root', children) })

describe('richTextToPlainText', () => {
  test('joins paragraphs and headings with one space and leaves the structure out', () => {
    const value = lexical(
      element('heading', [textNode('Walnut desk')], { tag: 'h2' }),
      element('paragraph', [textNode('Solid top, '), { ...textNode('oiled'), format: 1 }, textNode(' by hand.')]),
      element('paragraph', []),
      element('quote', [textNode('Lasts decades')]),
    )

    expect(richTextToPlainText(value)).toBe('Walnut desk Solid top, oiled by hand. Lasts decades')
  })

  test('text nodes of one word that differ in format stay one word', () => {
    expect(richTextToPlainText(lexical(element('paragraph', [textNode('un'), { ...textNode('break'), format: 1 }, textNode('able')])))).toBe(
      'unbreakable',
    )
  })

  test('reads nested lists item by item', () => {
    const value = lexical(
      element('list', [
        element('listitem', [textNode('Oak')], { value: 1 }),
        element(
          'listitem',
          [
            element('list', [
              element('listitem', [textNode('White oak')], { value: 1 }),
              element('listitem', [textNode('Red oak')], { value: 2 }),
            ]),
          ],
          { value: 2 },
        ),
        element('listitem', [textNode('Ash')], { value: 3 }),
      ]),
    )

    expect(richTextToPlainText(value)).toBe('Oak White oak Red oak Ash')
  })

  test('keeps the text of a link and drops its URL', () => {
    const value = lexical(
      element('paragraph', [
        textNode('See the '),
        element('link', [textNode('care guide')], { fields: { linkType: 'custom', url: 'https://example.com/care' } }),
        textNode('.'),
        element('autolink', [textNode('example.com')], { fields: { url: 'https://example.com' } }),
      ]),
    )

    expect(richTextToPlainText(value)).toBe('See the care guide.example.com')
  })

  test('turns line breaks and tabs into a space', () => {
    const value = lexical(
      element('paragraph', [textNode('first'), { type: 'linebreak', version: 1 }, textNode('second'), { type: 'tab', version: 1 }, textNode('third')]),
    )

    expect(richTextToPlainText(value)).toBe('first second third')
  })

  test('skips nodes without text and reads blocks of an unknown type', () => {
    const value = lexical(
      { type: 'upload', fields: null, relationTo: 'media', value: 7, version: 1 },
      { type: 'horizontalrule', version: 1 },
      element('some-custom-block', [textNode('custom text')]),
    )

    expect(richTextToPlainText(value)).toBe('custom text')
  })

  test('gives an empty string for an empty or missing description', () => {
    for (const value of [null, undefined, '', '   ', lexical(), lexical(element('paragraph', [])), { root: null }, {}]) {
      expect(richTextToPlainText(value)).toBe('')
    }
  })

  test('returns a plain string with its whitespace collapsed', () => {
    expect(richTextToPlainText('  Soft \n cotton\t shirt ')).toBe('Soft cotton shirt')
  })

  test('reads a Slate value', () => {
    const value = [
      { type: 'h1', children: [{ text: 'Title' }] },
      { children: [{ text: 'Body ' }, { type: 'link', children: [{ text: 'link' }], url: 'https://example.com' }] },
    ]

    expect(richTextToPlainText(value)).toBe('Title Body link')
  })

  test('gives an empty string for a shape it does not know, and does not throw', () => {
    const self: Record<string, unknown> = { type: 'paragraph' }
    self.children = [self]

    for (const value of [42, true, ['a', 'b'], { root: 'text' }, { root: { children: 'x' } }, { foo: { bar: 'baz' } }, self, () => 'x']) {
      expect(richTextToPlainText(value)).toBe('')
    }
  })
})

/** Starts Payload for one of the hosts and closes its database when the tests are done. */
const usePayload = (host: DescriptionTextHost): (() => Payload) => {
  let payload: Payload

  beforeAll(async () => {
    // Not `getPayload`, which keeps one instance per process on older Payload versions.
    payload = await new BasePayload().init({ config: buildDescriptionTextConfig(host) })
  })

  afterAll(async () => {
    if (typeof payload?.db.destroy === 'function') {
      await payload.db.destroy()
    }
  })

  return () => payload
}

const titles = (result: { docs: JsonObject[] }): string[] => result.docs.map((doc) => String(doc.title)).sort()

describe('a host with a localized description', () => {
  const getPayload = usePayload('localized')

  test('every locale has the text of its own description, and a search looks in the locale it is asked in', async () => {
    const payload = getPayload()
    const product: any = await payload.create({
      collection: 'products',
      data: { description: plainTextToLexical('Woollen blanket'), price: 40, status: 'active', title: 'Blanket' } as any,
      locale: 'en',
    })
    await payload.update({
      id: product.id,
      collection: 'products',
      data: { description: plainTextToLexical('Wollen deken'), title: 'Deken' } as any,
      locale: 'nl',
    })

    const stored: any = await payload.findByID({ id: product.id, collection: 'products', locale: 'all' })
    expect(stored[PRODUCT_DESCRIPTION_TEXT_FIELD]).toEqual({ en: 'Woollen blanket', nl: 'Wollen deken' })

    const english = getEcommerce(payload, { req: { locale: 'en' } as any }).products
    const dutch = getEcommerce(payload, { req: { locale: 'nl' } as any }).products
    expect(titles(await english.getProducts({ search: 'woollen' }))).toEqual(['Blanket'])
    expect(titles(await english.getProducts({ search: 'deken' }))).toEqual([])
    expect(titles(await dutch.getProducts({ search: 'wollen deken' }))).toEqual(['Deken'])
  })

  test('the backfill fills every locale and keeps the other localized fields', async () => {
    const payload = getPayload()
    const product: any = await payload.create({
      collection: 'products',
      data: {
        description: plainTextToLexical('Linen napkin'),
        price: 6,
        status: 'active',
        title: 'Napkin',
        variants: [{ name: 'Set of 4', inventory: 3 }],
      } as any,
      locale: 'en',
    })
    await payload.update({
      id: product.id,
      collection: 'products',
      data: { description: plainTextToLexical('Linnen servet'), title: 'Servet' } as any,
      locale: 'nl',
    })
    await forgetDescriptionText(payload, product.id, { en: null, nl: null })
    const before: any = await payload.findByID({ id: product.id, collection: 'products', depth: 0, locale: 'all' })
    const cleared: any = await payload.findByID({ id: product.id, collection: 'products', locale: 'all' })
    expect(Object.values(cleared[PRODUCT_DESCRIPTION_TEXT_FIELD] ?? {}).filter((text) => text != null)).toEqual([])

    const runsBefore = hostHookRuns['descriptionText-localized']
    const result = await backfillProductDescriptionText(payload, { batchSize: 1 })
    expect(result.updated).toBe(1)
    expect(result.checked).toBeGreaterThanOrEqual(2)
    expect(hostHookRuns['descriptionText-localized']).toBe(runsBefore)

    const after: any = await payload.findByID({ id: product.id, collection: 'products', depth: 0, locale: 'all' })
    expect(after[PRODUCT_DESCRIPTION_TEXT_FIELD]).toEqual({ en: 'Linen napkin', nl: 'Linnen servet' })
    expect(after.title).toEqual({ en: 'Napkin', nl: 'Servet' })
    expect(after.description).toEqual(before.description)
    expect(after.variants).toEqual(before.variants)
    if (adapterKeepsUpdatedAt) {
      expect(after.updatedAt).toBe(before.updatedAt)
    }

    expect(await backfillProductDescriptionText(payload)).toMatchObject({ updated: 0 })
  })
})

// Not on Postgres: Payload names the enum of the drafts' `_status` column like the enum
// of the plugin's `status` field (`enum_products_status`), so no product can be saved
// there when drafts are on, with or without the plain-text copy.
describe.skipIf(process.env.DATABASE_ADAPTER === 'postgres')('a host with drafts on products', () => {
  const getPayload = usePayload('drafts')

  beforeAll(async () => {
    // On MongoDB, Payload 3.37 leaves the versions collection and its indexes to be
    // created in the background at first use. A transaction that writes a version while
    // that is going on is aborted, so the collection is created here, outside one.
    await (getPayload().db as { versions?: Record<string, { ensureIndexes?: () => Promise<void> }> }).versions?.products?.ensureIndexes?.()
  })

  test('a draft save and a publish both store the text of their description', async () => {
    const payload = getPayload()
    const product: any = await payload.create({
      collection: 'products',
      data: { _status: 'published', description: plainTextToLexical('Published text'), price: 5, status: 'active', title: 'Drafted' } as any,
    })
    await payload.update({
      id: product.id,
      collection: 'products',
      data: { description: plainTextToLexical('Draft text') } as any,
      draft: true,
    })

    const published: any = await payload.findByID({ id: product.id, collection: 'products' })
    const draft: any = await payload.findByID({ id: product.id, collection: 'products', draft: true })
    expect(published[PRODUCT_DESCRIPTION_TEXT_FIELD]).toBe('Published text')
    expect(draft[PRODUCT_DESCRIPTION_TEXT_FIELD]).toBe('Draft text')

    // The search reads published products.
    const { products } = getEcommerce(payload)
    expect(titles(await products.getProducts({ search: 'published text' }))).toEqual(['Drafted'])
    expect(titles(await products.getProducts({ search: 'draft text' }))).toEqual([])
  })

  test('the backfill writes the published product only: no hook, no new version, the same updatedAt', async () => {
    const payload = getPayload()
    const product: any = await payload.create({
      collection: 'products',
      data: { _status: 'published', description: plainTextToLexical('Stoneware bowl'), price: 9, status: 'active', title: 'Bowl' } as any,
    })
    await forgetDescriptionText(payload, product.id)
    const before: any = await payload.findByID({ id: product.id, collection: 'products', depth: 0 })
    expect(before[PRODUCT_DESCRIPTION_TEXT_FIELD] ?? null).toBeNull()
    const versionsOf = async () =>
      (await payload.countVersions({ collection: 'products', where: { parent: { equals: product.id } } })).totalDocs
    const versionsBefore = await versionsOf()
    const runsBefore = hostHookRuns['descriptionText-drafts']

    expect((await backfillProductDescriptionText(payload)).updated).toBeGreaterThanOrEqual(1)

    const after: any = await payload.findByID({ id: product.id, collection: 'products', depth: 0 })
    expect(after[PRODUCT_DESCRIPTION_TEXT_FIELD]).toBe('Stoneware bowl')
    if (adapterKeepsUpdatedAt) {
      expect(after.updatedAt).toBe(before.updatedAt)
    }
    expect(await versionsOf()).toBe(versionsBefore)
    expect(hostHookRuns['descriptionText-drafts']).toBe(runsBefore)
    expect(titles(await getEcommerce(payload).products.getProducts({ search: 'stoneware' }))).toEqual(['Bowl'])
  })
})

describe('a host that made the description a textarea', () => {
  const getPayload = usePayload('textarea')

  test('the copy holds the string, and the search and the backfill work', async () => {
    const payload = getPayload()
    const product: any = await payload.create({
      collection: 'products',
      data: { description: 'Hand-thrown\nporcelain cup', price: 14, status: 'active', title: 'Cup' } as any,
    })
    expect(product[PRODUCT_DESCRIPTION_TEXT_FIELD]).toBe('Hand-thrown porcelain cup')

    const { products } = getEcommerce(payload)
    expect(titles(await products.getProducts({ search: 'PORCELAIN' }))).toEqual(['Cup'])
    expect(titles(await products.getProducts({ search: 'cup' }))).toEqual(['Cup'])

    await forgetDescriptionText(payload, product.id)
    expect(titles(await products.getProducts({ search: 'porcelain' }))).toEqual([])
    expect(await backfillProductDescriptionText(payload)).toEqual({ checked: 1, updated: 1 })
    expect(titles(await products.getProducts({ search: 'porcelain' }))).toEqual(['Cup'])
  })
})

describe('a host that removed the description', () => {
  const getPayload = usePayload('noDescription')

  test('Payload starts, products are saved and the search covers the title and the SKU', async () => {
    const payload = getPayload()
    const product: any = await payload.create({
      collection: 'products',
      data: { [PRODUCT_DESCRIPTION_TEXT_FIELD]: 'sent by a client', price: 3, sku: 'SPOON-1', status: 'active', title: 'Spoon' } as any,
    })
    expect(product[PRODUCT_DESCRIPTION_TEXT_FIELD]).toBe('')

    const { products } = getEcommerce(payload)
    expect(titles(await products.getProducts({ search: 'spoon' }))).toEqual(['Spoon'])
    expect(titles(await products.getProducts({ search: 'spoon-1' }))).toEqual(['Spoon'])
    expect(titles(await products.getProducts({ search: 'client' }))).toEqual([])
    expect(await backfillProductDescriptionText(payload)).toEqual({ checked: 1, updated: 0 })
  })
})

describe('a host that removed the plain-text copy', () => {
  const getPayload = usePayload('noDescriptionText')

  test('Payload starts, products are saved and the search covers the title and the SKU', async () => {
    const payload = getPayload()
    const product: any = await payload.create({
      collection: 'products',
      data: { description: plainTextToLexical('Olive wood'), price: 3, sku: 'FORK-1', status: 'active', title: 'Fork' } as any,
    })
    expect(product).not.toHaveProperty(PRODUCT_DESCRIPTION_TEXT_FIELD)

    const { products } = getEcommerce(payload)
    expect(titles(await products.getProducts({ search: 'fork' }))).toEqual(['Fork'])
    expect(titles(await products.getProducts({ search: 'fork-1' }))).toEqual(['Fork'])
    expect(titles(await products.getProducts({ search: 'olive' }))).toEqual([])
    expect(await backfillProductDescriptionText(payload)).toEqual({ checked: 0, updated: 0 })
  })
})
