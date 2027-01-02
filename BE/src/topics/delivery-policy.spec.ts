import { DeliveryPolicyError, effectivePolicy, effectiveTopicPolicy, nextTry, retryDelays, subscriptionDeliveryPolicy, topicDeliveryPolicy } from './delivery-policy';
import examples from './delivery-policy-examples.json';

const asText = (sent: unknown): string => (typeof sent === 'string' ? sent : JSON.stringify(sent));
const parsed = (kept: string | null): unknown => (kept === null ? null : JSON.parse(kept));

describe("a delivery policy, as SNS's, case by case", () => {
  it.each(examples.delays)('$title: the delays between its tries', ({ policy, delays }) => {
    const { healthyRetryPolicy } = effectivePolicy(subscriptionDeliveryPolicy(JSON.stringify({ healthyRetryPolicy: policy }), false), null);

    expect(retryDelays(healthyRetryPolicy).map((delay) => Math.round(delay * 10) / 10)).toEqual(delays);
  });

  it.each(examples.ofATopic)("a topic's, $title", ({ sent, kept, effective }) => {
    const policy = topicDeliveryPolicy(asText(sent));

    expect(parsed(policy)).toEqual(kept);
    // In SNS's order too, as the text is what a client gets.
    expect(JSON.stringify(effectiveTopicPolicy(policy))).toBe(JSON.stringify(effective));
  });

  it.each(examples.ofASubscription)("a subscription's, $title", ({ sent, topic, raw, kept, effective }) => {
    const policy = sent === null ? null : subscriptionDeliveryPolicy(asText(sent), raw);

    expect(JSON.stringify(parsed(policy))).toBe(JSON.stringify(kept));
    expect(JSON.stringify(effectivePolicy(policy, topic === null ? null : topicDeliveryPolicy(asText(topic))))).toBe(JSON.stringify(effective));
  });

  it.each(examples.refused)('refused, a $of\'s: $title', ({ of, sent, raw, says }: { of: string; sent: unknown; raw?: boolean; says: string }) => {
    const read = () => (of === 'topic' ? topicDeliveryPolicy(asText(sent)) : subscriptionDeliveryPolicy(asText(sent), raw ?? false));

    expect(read).toThrow(new DeliveryPolicyError(says.replace('DeliveryPolicy: ', '')));
  });

  it('is taken off by an empty text, and by one that says nothing', () => {
    expect([topicDeliveryPolicy(''), topicDeliveryPolicy('{}'), topicDeliveryPolicy('null'), subscriptionDeliveryPolicy('', false), subscriptionDeliveryPolicy('{}', true)]).toEqual([null, null, null, null, null]);
  });
});

describe('when a message that failed is tried again', () => {
  const now = new Date('2027-01-02T04:00:00Z');
  const policy = effectivePolicy(null, null);
  const after = (tries: number, random: number) => nextTry(policy, tries, now, () => random)?.toISOString();

  it('after each delay of its policy, a tenth later at most, and no more once it has had them all', () => {
    expect([after(1, 0), after(3, 0), after(1, 0.999999)]).toEqual(['2027-01-02T04:00:20.000Z', '2027-01-02T04:00:20.000Z', '2027-01-02T04:00:21.999Z']);
    expect(nextTry(policy, 4, now)).toBeNull();
  });
});
