import { ReceivedRow, receivedOf, sequenceNumberText, takenOf } from './customer-messages';

const row: ReceivedRow = {
  id: '7',
  message_id: '5f8a1f0e-6c1d-4a3b-9d57-2f6f0f3f7a11',
  body: 'an order',
  message_group_id: null,
  deduplication_id: null,
  sequence_number: null,
  attributes: null,
  sent_at: new Date('2027-01-02T10:00:00Z'),
  receive_count: 1,
  first_received_at: new Date('2027-01-02T10:00:01Z'),
  size_bytes: 8,
  source_queue_arn: null,
  earlier_receives: 0,
};

describe("customers' messages, as a receive reads them", () => {
  it('writes a sequence number in twenty digits, so that two compare as text as they do as numbers', () => {
    const numbers = ['9', '10', '9223372036854775807'].map(sequenceNumberText);

    expect(numbers).toEqual(['10000000000000000009', '10000000000000000010', '19223372036854775807']);
    expect([...numbers].sort()).toEqual(numbers);
  });

  it("gives a FIFO queue's message its group, its deduplication ID and its number, and a standard queue's none of what it hasn't", () => {
    expect(receivedOf({ ...row, message_group_id: 'customer-42', deduplication_id: 'order-1', sequence_number: '12' })).toMatchObject({
      messageGroupId: 'customer-42',
      deduplicationId: 'order-1',
      sequenceNumber: '10000000000000000012',
    });
    expect(Object.keys(receivedOf(row))).toEqual(['id', 'messageId', 'body', 'meta', 'sentAt', 'receiveCount', 'firstReceivedAt', 'sizeBytes']);
  });

  it('tells the messages received from those it met spent, in their order', () => {
    const taken = takenOf([row, { id: '8', message_id: null }, { ...row, id: '9' }]);

    expect([taken.received.map(({ id }) => id), taken.spent]).toEqual([['7', '9'], ['8']]);
  });
});
