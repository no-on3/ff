// {{name}}'s receipts: one for every order published to the topic. Yours to change: send it by e-mail, or keep it in a
// bucket.
import { each } from './orders.mjs';

export const handler = (event) => each(event, receipt);

export async function receipt({ customer, total }) {
  if (typeof customer !== 'string' || customer === '') throw new Error('No customer to make the receipt for');
  if (typeof total !== 'number') throw new Error('No total to write on the receipt');
  return `A receipt of ${total.toFixed(3)} TND for ${customer}`;
}
