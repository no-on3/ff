// {{name}}'s deliveries: the orders to bring to someone's home, which the subscription's FilterPolicy in template.yaml
// chooses, so that this function is never called for the others. Yours to change: tell the courier.
import { each } from './orders.mjs';

export const handler = (event) => each(event, delivery);

export async function delivery({ customer, address }) {
  if (typeof address !== 'string' || address === '') throw new Error('No address to bring it to');
  return `To bring to ${customer}, ${address}`;
}
