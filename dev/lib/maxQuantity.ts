/**
 * The highest quantity the demo's cart reports for a line: the plugin's `maxQuantityCap`
 * option, passed in payload.config.ts.
 *
 * It lives in a file of its own because the cart page, a client component, needs the same
 * number: a line whose `maxQuantity` is below it has that many left in stock, and one
 * that is equal to it has "enough". Importing the plugin itself into a client component
 * for one number would pull server code into the browser bundle.
 */
export const MAX_QUANTITY_CAP = 10;
