import { Filter, FilterWork, Verdict, attributesAsRead, bodyAsRead, filterOf, verdictOf } from '../common/filter-policy';
import { Publication, textFor } from './sns-messages';
import { TopicSubscription } from './topic-subscription.entity';

/**
 * What the subscriptions' filter policies say of one publish's messages, each
 * policy and each message read once. They share the work one publish is given:
 * past it, none of those left can say, and the message fails for each.
 */
export class SubscriptionFilters {
  private readonly work = new FilterWork();
  private readonly filters = new Map<string, Filter | null>();
  private readonly attributes = new Map<Publication, unknown>();
  private readonly bodies = new Map<string, unknown>();

  /** Whether the subscription wants the message, as its policy says: any, when it has none. */
  verdict(subscription: TopicSubscription, publication: Publication): Verdict {
    const filter = once(this.filters, subscription.id, () => (subscription.filterPolicy === null ? null : filterOf(subscription.filterPolicy, subscription.filterPolicyScope)));
    return filter ? verdictOf(filter, this.asRead(subscription, publication), this.work) : 'wanted';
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
