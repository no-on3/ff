import { Filter, FilterWork, attributesAsRead, bodyAsRead, filterOf, verdictOf } from './filter-policy';
import { Publication, textFor } from './sns-messages';
import { TopicSubscription } from './topic-subscription.entity';

/**
 * What the subscriptions' filter policies say of one publish's messages, each
 * policy and each message read once. They share the work one publish is given:
 * past it, a message is wanted by none of those left, and isn't counted as
 * filtered out either.
 */
export class SubscriptionFilters {
  /** How many they left out, a message to a subscription one. */
  filteredOut = 0;
  private readonly work = new FilterWork();
  private readonly filters = new Map<string, Filter | null>();
  private readonly attributes = new Map<Publication, unknown>();
  private readonly bodies = new Map<string, unknown>();

  /** Whether the subscription gets the message: any, when it has no policy. */
  want(subscription: TopicSubscription, publication: Publication): boolean {
    const filter = once(this.filters, subscription.id, () => (subscription.filterPolicy === null ? null : filterOf(subscription.filterPolicy, subscription.filterPolicyScope)));
    if (!filter) return true;
    const verdict = verdictOf(filter, this.asRead(subscription, publication), this.work);
    if (verdict === 'unwanted') this.filteredOut += 1;
    return verdict === 'wanted';
  }

  private asRead({ protocol, filterPolicyScope }: TopicSubscription, publication: Publication): unknown {
    if (filterPolicyScope === 'MessageAttributes') return once(this.attributes, publication, () => attributesAsRead(publication.attributes));
    const body = textFor(protocol, publication);
    return once(this.bodies, body, () => bodyAsRead(body));
  }
}

/** What `make` makes of the key, made at its first time alone. */
function once<K, V>(made: Map<K, V>, key: K, make: () => V): V {
  if (!made.has(key)) made.set(key, make());
  return made.get(key) as V;
}
