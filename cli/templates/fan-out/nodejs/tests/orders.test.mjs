// The two functions, outside their CodeUri so that no package holds them: node --test, from the application's folder.
// Their batch is SQS's event, as Lambda gives it, each message's body an order as it was published.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { delivery, handler as deliveries } from '../src/delivery.mjs';
import { each } from '../src/orders.mjs';
import { handler as receipts, receipt } from '../src/receipt.mjs';

const event = async (name) => JSON.parse(await readFile(new URL(`../events/${name}.json`, import.meta.url), 'utf8'));

test('a receipt is made for every order, one without an address too', async () => {
  assert.deepEqual(await receipts(await event('batch')), { batchItemFailures: [] });
  assert.equal(await receipt(await event('pickup-order')), 'A receipt of 42.500 TND for Amira');
});

test('a delivery needs an address: an order without one is named failed, alone', async () => {
  const batch = await event('batch');

  assert.deepEqual(await deliveries(batch), { batchItemFailures: [{ itemIdentifier: batch.Records[1].messageId }] });
  assert.equal(await delivery(await event('home-order')), 'To bring to Sami, 12 rue de Marseille, Tunis');
});

test('a receipt needs a customer and a total', async () => {
  await assert.rejects(receipt({ total: 3 }), /No customer/);
  await assert.rejects(receipt({ customer: 'Amira', total: '3' }), /No total/);
});

test('a message that is no order fails alone, and the orders after it are done', async () => {
  const done = [];
  const Records = ['not json', 'null', '{"order": "A-20"}'].map((body, index) => ({ messageId: `id-${index}`, body }));

  const answer = await each({ Records }, async (order) => done.push(order.order));

  assert.deepEqual(answer, { batchItemFailures: [{ itemIdentifier: 'id-0' }, { itemIdentifier: 'id-1' }] });
  assert.deepEqual(done, ['A-20']);
});
