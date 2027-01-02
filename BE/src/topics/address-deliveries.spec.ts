import { headersOf, outcomeOf } from './address-deliveries';

describe("what an address's answer says of a try, as SNS reads it", () => {
  it.each([
    [200, 'delivered'],
    [204, 'delivered'],
    [299, 'delivered'],
    [301, 'never'],
    [400, 'never'],
    [401, 'never'],
    [404, 'never'],
    [408, 'never'],
    [429, 'again'],
    [500, 'again'],
    [503, 'again'],
    [599, 'again'],
  ] as const)('%i: %s', (status, outcome) => expect(outcomeOf(status)).toBe(outcome));
});

describe("a request's headers, SNS's", () => {
  const of = (attributes: Parameters<typeof headersOf>[2]['attributes']) => headersOf('topic', 'topic:subscription', { message_id: 'message', attributes }, 'application/json');

  it('name the message, its topic and its subscription, and the type its policy gives', () => {
    expect(of({ type: 'Notification', raw: true })).toMatchObject({
      'x-amz-sns-message-type': 'Notification',
      'x-amz-sns-message-id': 'message',
      'x-amz-sns-topic-arn': 'topic',
      'x-amz-sns-subscription-arn': 'topic:subscription',
      'x-amz-sns-rawdelivery': 'true',
      'content-type': 'application/json',
    });
    expect(of({ type: 'Notification' })).not.toHaveProperty('x-amz-sns-rawdelivery');
  });

  it("say of what FF asks that it is text, and name no subscription that isn't confirmed", () => {
    expect(of({ type: 'UnsubscribeConfirmation' })).toMatchObject({ 'content-type': 'text/plain; charset=UTF-8', 'x-amz-sns-subscription-arn': 'topic:subscription' });
    expect(of({ type: 'SubscriptionConfirmation' })).not.toHaveProperty('x-amz-sns-subscription-arn');
  });
});
