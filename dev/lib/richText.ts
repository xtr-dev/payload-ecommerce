import type { Product } from '../payload-types';

/** What a Lexical rich-text field stores, as Payload's generated types describe it. */
export type LexicalDocument = NonNullable<Product['description']>;

/**
 * Builds the value a Lexical rich-text field stores for plain text: one paragraph per
 * line of `text`. A rich-text field given a bare string saves it, but the admin's editor
 * cannot open it and shows an error in place of the field.
 */
export const plainTextToLexical = (text: string): LexicalDocument => ({
  root: {
    type: 'root',
    children: text.split(/\r?\n/).map((line) => ({
      type: 'paragraph',
      children:
        line === ''
          ? []
          : [{ type: 'text', detail: 0, format: 0, mode: 'normal', style: '', text: line, version: 1 }],
      direction: 'ltr',
      format: '',
      indent: 0,
      textFormat: 0,
      textStyle: '',
      version: 1,
    })),
    direction: 'ltr',
    format: '',
    indent: 0,
    version: 1,
  },
});

/** True for a value with the shape of a stored Lexical document. */
export const isLexicalState = (value: unknown): value is LexicalDocument =>
  typeof value === 'object' &&
  value !== null &&
  Array.isArray((value as { root?: { children?: unknown } }).root?.children);
