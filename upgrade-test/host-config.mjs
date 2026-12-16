// How the host of the upgrade test adds the plugin to its Payload config. Both the old
// version and the build load this file, so it uses only what both export.
import { lexicalEditor } from '@payloadcms/richtext-lexical'
import { payloadEcommerce } from '@xtr-dev/payload-ecommerce'

export default () => ({
  collections: [
    // The plugin's default access rules read `role` to tell shop admins from customers.
    {
      slug: 'users',
      auth: true,
      fields: [{ name: 'role', type: 'select', defaultValue: 'customer', options: ['admin', 'customer'], required: true }],
    },
    // Product images relate to this collection. The test stores no files.
    { slug: 'media', fields: [{ name: 'alt', type: 'text' }] },
  ],
  // The product description is a rich text field that uses the host's editor.
  editor: lexicalEditor(),
  plugins: [payloadEcommerce({})],
})
