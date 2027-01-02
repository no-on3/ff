import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, IsNull, MoreThan, Not, Repository } from 'typeorm';
import { PlanView } from '../plans/plan-limits';
import { QueueKind } from '../queues/queue.entity';
import { isFifoName } from '../queues/sqs-attributes';
import { ResourceTagsService, taggedTopic } from '../tags/resource-tags.service';
import { DEFAULT_MESSAGE_BYTES, SubscriptionSettings, TopicSettings, hasSettings, hasSubscriptionSettings } from './sns-attributes';
import { invalidParameter, notFound, subscriptionLimitExceeded, topicLimitExceeded } from './sns-error';
import { SubscriptionConfirmations, tokenHash } from './subscription-confirmations';
import { SubscriptionProtocol, TopicSubscription } from './topic-subscription.entity';
import { Topic } from './topic.entity';

/** A page of a list, and the key its last entry has, after which the next one begins. */
export interface Page<T> {
  entries: T[];
  next?: string;
}

/** A subscription with its topic's name, as the lists of an account's give it. */
export type ListedSubscription = TopicSubscription & { topic: Topic };

/** How many subscriptions a topic has: those that get its messages, and those that wait for their address to confirm them. */
export interface SubscriptionCounts {
  confirmed: number;
  pending: number;
}

/** What waits for a subscription's address: how many messages, and since when the oldest of them does. */
export interface Waiting {
  messages: number;
  since: Date;
}

/** How many a list reads at once, of those given whole. */
const PAGE = 1000;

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
    private readonly confirmations: SubscriptionConfirmations,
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
      const topic = await manager.save(Topic, manager.create(Topic, { accountId, name, fifo: isFifoName(name), ...settings }));
      await this.tags.putNew(manager, accountId, taggedTopic(topic), tags);
      return { topic, created: true };
    });
  }

  /** The topic's settings as `change` leaves them, under its lock, so that of two changes at once none is lost. */
  async change(topic: Topic, change: (topic: Topic) => Partial<TopicSettings>): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const settings = change(await this.locked(manager, topic.id));
      if ((settings.maximumMessageSize ?? 0) > DEFAULT_MESSAGE_BYTES && (await manager.exists(TopicSubscription, { where: { topicId: topic.id, protocol: 'https' }, withDeleted: true }))) {
        throw invalidParameter(`MaximumMessageSize Reason: the topic has an address subscribed, which gets messages of ${DEFAULT_MESSAGE_BYTES} bytes at most`);
      }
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

  /** Every topic of the account, by name. */
  all(accountId: string): Promise<Topic[]> {
    return whole((after) => this.list(accountId, null, PAGE, after));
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

  /** Every subscription of these, by ID, with its topic. */
  allSubscriptions(of: SubscriptionsOf): Promise<ListedSubscription[]> {
    return whole((after) => this.listSubscriptions(of, PAGE, after));
  }

  /** What waits for each address subscribed to the account's topics, by the subscription's ID: FF's own request to confirm it among them. */
  async waiting(accountId: string, now: Date): Promise<Map<string, Waiting>> {
    const rows = await this.dataSource.query<Array<{ subscription_id: string; messages: number; since: Date }>>(
      `SELECT q."subscription_id", count(*)::int AS "messages", min(m."sent_at") AS "since"
         FROM "queues" q JOIN "queue_messages" m ON m."queue_id" = q."id"
        WHERE q."account_id" = $1 AND q."kind" = $2 AND m."expires_at" > $3
        GROUP BY q."subscription_id"`,
      [accountId, QueueKind.SUBSCRIPTION, now],
    );
    return new Map(rows.map(({ subscription_id: id, messages, since }) => [id, { messages, since }]));
  }

  /** How many subscriptions each topic has, the account's or that one alone, by the topic's ID; one that has none isn't there. */
  async subscriptionCounts(of: { accountId: string } | { topicId: string }): Promise<Map<string, SubscriptionCounts>> {
    const rows = await this.subscriptions
      .createQueryBuilder('subscription')
      .select('subscription.topicId', 'topic')
      .addSelect('count(subscription.confirmedAt)::int', 'confirmed')
      .addSelect('(count(*) - count(subscription.confirmedAt))::int', 'pending')
      .where(of)
      .groupBy('subscription.topicId')
      .getRawMany<{ topic: string } & SubscriptionCounts>();
    return new Map(rows.map(({ topic, confirmed, pending }) => [topic, { confirmed, pending }]));
  }

  /** How many the topic has. */
  async subscriptionsOf({ id }: Pick<Topic, 'id'>): Promise<SubscriptionCounts> {
    return (await this.subscriptionCounts({ topicId: id })).get(id) ?? { confirmed: 0, pending: 0 };
  }

  /** The account's subscription of that ID, with its topic. */
  async findSubscription(accountId: string, id: string): Promise<ListedSubscription | null> {
    return (await this.subscriptions.findOne({ where: { accountId, id }, relations: { topic: true } })) as ListedSubscription | null;
  }

  /**
   * A subscription of that endpoint, made with these settings; or the one the
   * topic has of it, when it has the values given, and a refusal when it has
   * others. Answers whether it was made now. An address is asked to confirm
   * it, and asked again each time it is subscribed until it has.
   */
  async subscribe(
    { id: topicId }: Topic,
    protocol: SubscriptionProtocol,
    endpoint: string,
    settings: Partial<SubscriptionSettings>,
    plan: PlanView,
    now = new Date(),
  ): Promise<{ subscription: TopicSubscription; created: boolean }> {
    const key = protocol === 'https' ? await this.confirmations.key() : null;
    return this.dataSource.transaction(async (manager) => {
      const topic = await this.locked(manager, topicId);
      const existing = await manager.findOneBy(TopicSubscription, { topicId, protocol, endpoint });
      if (existing && !hasSubscriptionSettings(existing, settings)) throw invalidParameter('Attributes Reason: Subscription already exists with different attributes');
      if (!existing && key && (topic.maximumMessageSize ?? 0) > DEFAULT_MESSAGE_BYTES) {
        throw invalidParameter(`Endpoint Reason: an address gets messages of ${DEFAULT_MESSAGE_BYTES} bytes at most, and the topic takes larger ones`);
      }
      const subscription = existing ?? (await this.newSubscription(manager, { topicId, accountId: topic.accountId, protocol, endpoint, ...settings, confirmedAt: key ? null : now, confirmationAuthenticated: !key }, plan));
      if (key && subscription.confirmedAt === null) await this.confirmations.ask(manager, topic, subscription, 'SubscriptionConfirmation', key, now);
      return { subscription, created: !existing };
    });
  }

  /**
   * A subscription where the plan has a place for one. Those their links ended
   * have none of their own while they wait to be taken back: the new one is in
   * the place of that of its own endpoint, then of those that waited longest.
   */
  private async newSubscription(manager: EntityManager, made: Partial<TopicSubscription> & Pick<TopicSubscription, 'topicId' | 'protocol' | 'endpoint'>, plan: PlanView): Promise<TopicSubscription> {
    const { topicId, protocol, endpoint } = made;
    const { subscriptionsPerTopic: limit } = plan.limits;
    const others = await manager.countBy(TopicSubscription, { topicId });
    if (others >= limit) throw subscriptionLimitExceeded(`The ${plan.name} plan allows ${limit === 1 ? '1 subscription' : `${limit} subscriptions`} per topic: delete one first.`);
    await manager.delete(TopicSubscription, { topicId, protocol, endpoint, deletedAt: Not(IsNull()) });
    await manager.query(
      `DELETE FROM "topic_subscriptions" WHERE "id" IN (SELECT "id" FROM "topic_subscriptions" WHERE "topic_id" = $1 AND "deleted_at" IS NOT NULL ORDER BY "deleted_at" DESC, "id" OFFSET $2)`,
      [topicId, limit - others - 1],
    );
    return manager.save(TopicSubscription, manager.create(TopicSubscription, made));
  }

  /**
   * Confirms the subscription whose address was given this token, or takes it
   * back when its link had ended it; asked again with the same token, answers
   * the same. Null for a token that is none of FF's, or past its end.
   * `account` is that of the key that signed for it, none for the link alone.
   */
  async confirm(token: string, { account, authenticateOnUnsubscribe }: { account?: string; authenticateOnUnsubscribe: boolean }, now = new Date()): Promise<{ subscription: ListedSubscription; confirmed: boolean } | null> {
    const asked = { where: { confirmationToken: tokenHash(token), confirmableUntil: MoreThan(now) }, withDeleted: true };
    const found = await this.subscriptions.findOne(asked);
    if (!found) return null;
    return this.dataSource.transaction(async (manager) => {
      const topic = await this.locked(manager, found.topicId);
      const subscription = await manager.findOne(TopicSubscription, { ...asked, lock: { mode: 'for_no_key_update' } });
      if (!subscription) return null;
      const { id, confirmedAt, deletedAt } = subscription;
      if (confirmedAt && !deletedAt) return { subscription: Object.assign(subscription, { topic }), confirmed: false };
      const confirmationAuthenticated = account === topic.accountId;
      const changes = { confirmedAt: confirmedAt ?? now, deletedAt: null, confirmationAuthenticated, authenticateOnUnsubscribe: confirmationAuthenticated && authenticateOnUnsubscribe };
      await manager.update(TopicSubscription, { id }, changes);
      if (deletedAt) await manager.decrement(Topic, { id: topic.id }, 'subscriptionsDeleted', 1);
      return { subscription: Object.assign(subscription, changes, { topic }), confirmed: true };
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
    return this.ended(subscription, async (manager) => void (await manager.delete(TopicSubscription, { id: subscription.id })));
  }

  /**
   * Ends the subscription as the link in its messages does, for whoever
   * followed it: an address's is kept for as long as it may take it back, and
   * told so with a token; any other is deleted.
   */
  async unsubscribeByLink(subscription: TopicSubscription, now = new Date()): Promise<boolean> {
    if (subscription.protocol !== 'https' || subscription.confirmedAt === null) return this.unsubscribe(subscription);
    const key = await this.confirmations.key();
    return this.ended(subscription, async (manager, topic) => {
      await manager.update(TopicSubscription, { id: subscription.id }, { deletedAt: now });
      await this.confirmations.ask(manager, topic, subscription, 'UnsubscribeConfirmation', key, now);
    });
  }

  /** Ends the subscription by `end`, and counts it; false when it was gone already. */
  private ended({ id, topicId }: TopicSubscription, end: (manager: EntityManager, topic: Topic) => Promise<void>): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      // The topic first, as a topic's own deletion takes it before its subscriptions.
      const topic = await manager.findOne(Topic, { where: { id: topicId }, lock: { mode: 'for_no_key_update' } });
      if (!topic || !(await manager.existsBy(TopicSubscription, { id }))) return false;
      await end(manager, topic);
      await manager.increment(Topic, { id: topicId }, 'subscriptionsDeleted', 1);
      return true;
    });
  }

  /** Deletes the subscriptions whose token ended before their address used it: those never confirmed, and those their links ended. Answers how many. */
  async removeUnconfirmed(now = new Date()): Promise<number> {
    const [, removed] = await this.dataSource.query<[unknown[], number]>(
      `DELETE FROM "topic_subscriptions" WHERE "id" IN (
         SELECT "id" FROM "topic_subscriptions" WHERE "confirmable_until" <= $1 AND ("confirmed_at" IS NULL OR "deleted_at" IS NOT NULL) FOR UPDATE SKIP LOCKED)`,
      [now],
    );
    return removed;
  }
}

/** A list read one past its page: the page, and where the next begins when there is one. */
function pageOf<T>(found: T[], max: number, keyOf: (entry: T) => string): Page<T> {
  const entries = found.slice(0, max);
  return found.length > max ? { entries, next: keyOf(entries[entries.length - 1]) } : { entries };
}

/** Every page of a list, one after the other. */
async function whole<T>(page: (after?: string) => Promise<Page<T>>): Promise<T[]> {
  const all: T[] = [];
  let next: string | undefined;
  do {
    const read = await page(next);
    all.push(...read.entries);
    next = read.next;
  } while (next !== undefined);
  return all;
}
