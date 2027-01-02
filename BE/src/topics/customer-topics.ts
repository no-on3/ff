import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { PlanView } from '../plans/plan-limits';
import { ResourceTagsService, taggedTopic } from '../tags/resource-tags.service';
import { SubscriptionSettings, TopicSettings, hasSettings, hasSubscriptionSettings } from './sns-attributes';
import { invalidParameter, notFound, subscriptionLimitExceeded, topicLimitExceeded } from './sns-error';
import { SubscriptionProtocol, TopicSubscription } from './topic-subscription.entity';
import { Topic } from './topic.entity';

/** A page of a list, and the key its last entry has, after which the next one begins. */
export interface Page<T> {
  entries: T[];
  next?: string;
}

/** A subscription with its topic's name, as the lists of an account's give it. */
export type ListedSubscription = TopicSubscription & { topic: Topic };

/** Which subscriptions a list is of: one topic's, or the account's, to the topics of those names when a key names some. */
type SubscriptionsOf = { topicId: string } | { accountId: string; topics: string[] | null };

/**
 * Customers' topics and their subscriptions (ADR 0021), as Amazon SNS keeps
 * them: made within the plan's limits, a topic under its account's lock and a
 * subscription under its topic's, so that two at once can't both take the
 * last place. Made again as it is, either answers the one there is.
 */
@Injectable()
export class CustomerTopics {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Topic) private readonly topics: Repository<Topic>,
    @InjectRepository(TopicSubscription) private readonly subscriptions: Repository<TopicSubscription>,
    private readonly tags: ResourceTagsService,
  ) {}

  /** The account's topic of that name. */
  find(accountId: string, name: string): Promise<Topic | null> {
    return this.topics.findOneBy({ accountId, name });
  }

  /**
   * A topic made with these settings and tags; or the topic of that name there
   * is, when it has the values and the tags given, as SNS's CreateTopic
   * answers, and a refusal when it has others. Answers whether it was made now.
   */
  create(accountId: string, name: string, settings: Partial<TopicSettings>, tags: Record<string, string>, plan: PlanView): Promise<{ topic: Topic; created: boolean }> {
    return this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT 1 FROM "accounts" WHERE "id" = $1 FOR NO KEY UPDATE', [accountId]);
      const existing = await manager.findOneBy(Topic, { accountId, name });
      if (existing) {
        if (!hasSettings(existing, settings)) throw invalidParameter('Attributes Reason: Topic already exists with different attributes');
        const has = Object.keys(tags).length > 0 ? await this.tags.of(taggedTopic(existing), manager) : {};
        if (Object.entries(tags).some(([key, value]) => has[key] !== value)) throw invalidParameter('Tags Reason: Topic already exists with different tags');
        return { topic: existing, created: false };
      }
      const { topics: limit } = plan.limits;
      if ((await manager.countBy(Topic, { accountId })) >= limit) {
        throw topicLimitExceeded(limit === 0 ? `The ${plan.name} plan has no topics.` : `The ${plan.name} plan allows ${limit === 1 ? '1 topic' : `${limit} topics`} per account: delete one first.`);
      }
      const topic = await manager.save(Topic, manager.create(Topic, { accountId, name, ...settings }));
      await this.tags.putNew(manager, accountId, taggedTopic(topic), tags);
      return { topic, created: true };
    });
  }

  /** The topic's settings as `change` leaves them, under its lock, so that of two changes at once none is lost. */
  async change(topic: Topic, change: (topic: Topic) => Partial<TopicSettings>): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const settings = change(await this.locked(manager, topic.id));
      if (Object.keys(settings).length > 0) await manager.update(Topic, { id: topic.id }, settings);
    });
  }

  private async locked(manager: EntityManager, id: string): Promise<Topic> {
    const topic = await manager.findOne(Topic, { where: { id }, lock: { mode: 'for_no_key_update' } });
    if (!topic) throw notFound('Topic does not exist');
    return topic;
  }

  /** Deletes the topic, its subscriptions with it. */
  async delete(topic: Topic): Promise<void> {
    await this.topics.delete({ id: topic.id });
  }

  /** The account's topics by name, or those of `names`, `max` at most, after the one named `after`. */
  async list(accountId: string, names: string[] | null, max: number, after = ''): Promise<Page<Topic>> {
    const query = this.topics.createQueryBuilder('topic').where('topic.accountId = :accountId AND topic.name > :after', { accountId, after });
    if (names) query.andWhere('topic.name = ANY(:names)', { names });
    const found = await query
      .orderBy('topic.name', 'ASC')
      .limit(max + 1)
      .getMany();
    return pageOf(found, max, ({ name }) => name);
  }

  /** Subscriptions with their topics, by ID, `max` at most, after the one of ID `after`. */
  async listSubscriptions(of: SubscriptionsOf, max: number, after = '00000000-0000-0000-0000-000000000000'): Promise<Page<ListedSubscription>> {
    const query = this.subscriptions.createQueryBuilder('subscription').innerJoinAndSelect('subscription.topic', 'topic').where('subscription.id > :after', { after });
    if ('topicId' in of) query.andWhere('subscription.topicId = :topicId', { topicId: of.topicId });
    else query.andWhere('subscription.accountId = :accountId', { accountId: of.accountId });
    if ('topics' in of && of.topics) query.andWhere('topic.name = ANY(:topics)', { topics: of.topics });
    const found = await query
      .orderBy('subscription.id', 'ASC')
      .limit(max + 1)
      .getMany();
    return pageOf(found as ListedSubscription[], max, ({ id }) => id);
  }

  /** How many subscriptions the topic has. */
  subscriptionsOf(topic: Pick<Topic, 'id'>): Promise<number> {
    return this.subscriptions.countBy({ topicId: topic.id });
  }

  /** How many each of the account's topics has, by the topic's ID; one that has none isn't there. */
  async subscriptionCounts(accountId: string): Promise<Map<string, number>> {
    const rows = await this.subscriptions
      .createQueryBuilder('subscription')
      .select('subscription.topicId', 'topic')
      .addSelect('count(*)::int', 'count')
      .where('subscription.accountId = :accountId', { accountId })
      .groupBy('subscription.topicId')
      .getRawMany<{ topic: string; count: number }>();
    return new Map(rows.map(({ topic, count }) => [topic, count]));
  }

  /** The account's subscription of that ID, with its topic. */
  async findSubscription(accountId: string, id: string): Promise<ListedSubscription | null> {
    return (await this.subscriptions.findOne({ where: { accountId, id }, relations: { topic: true } })) as ListedSubscription | null;
  }

  /**
   * A subscription of that endpoint, made with these settings; or the one the
   * topic has of it, when it has the values given, and a refusal when it has
   * others. Answers whether it was made now.
   */
  subscribe(topic: Topic, protocol: SubscriptionProtocol, endpoint: string, settings: Partial<SubscriptionSettings>, plan: PlanView): Promise<{ subscription: TopicSubscription; created: boolean }> {
    return this.dataSource.transaction(async (manager) => {
      await this.locked(manager, topic.id);
      const existing = await manager.findOneBy(TopicSubscription, { topicId: topic.id, protocol, endpoint });
      if (existing) {
        if (!hasSubscriptionSettings(existing, settings)) throw invalidParameter('Attributes Reason: Subscription already exists with different attributes');
        return { subscription: existing, created: false };
      }
      const { subscriptionsPerTopic: limit } = plan.limits;
      if ((await manager.countBy(TopicSubscription, { topicId: topic.id })) >= limit) {
        throw subscriptionLimitExceeded(`The ${plan.name} plan allows ${limit === 1 ? '1 subscription' : `${limit} subscriptions`} per topic: delete one first.`);
      }
      const subscription = await manager.save(TopicSubscription, manager.create(TopicSubscription, { topicId: topic.id, accountId: topic.accountId, protocol, endpoint, ...settings }));
      return { subscription, created: true };
    });
  }

  /** The subscription's settings as `change` leaves them, under its lock, as a topic's. */
  async changeSubscription({ id }: TopicSubscription, change: (subscription: TopicSubscription) => Partial<SubscriptionSettings>): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const subscription = await manager.findOne(TopicSubscription, { where: { id }, lock: { mode: 'for_no_key_update' } });
      if (!subscription) throw notFound('Subscription does not exist');
      const settings = change(subscription);
      if (Object.keys(settings).length > 0) await manager.update(TopicSubscription, { id }, settings);
    });
  }

  /** Deletes the subscription, which its topic counts; false when it was gone already. */
  unsubscribe(subscription: TopicSubscription): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      // The topic first, as a topic's own deletion takes it before its subscriptions.
      await manager.findOne(Topic, { where: { id: subscription.topicId }, lock: { mode: 'for_no_key_update' } });
      const { affected } = await manager.delete(TopicSubscription, { id: subscription.id });
      if (!affected) return false;
      await manager.increment(Topic, { id: subscription.topicId }, 'subscriptionsDeleted', 1);
      return true;
    });
  }
}

/** A list read one past its page: the page, and where the next begins when there is one. */
function pageOf<T>(found: T[], max: number, keyOf: (entry: T) => string): Page<T> {
  const entries = found.slice(0, max);
  return found.length > max ? { entries, next: keyOf(entries[entries.length - 1]) } : { entries };
}
