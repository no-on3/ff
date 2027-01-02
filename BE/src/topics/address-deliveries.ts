import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { AccountStatus } from '../accounts/entities/account.entity';
import { describeError } from '../common/describe-error';
import { postWebhook } from '../notifications/webhook-client';
import { resolveWebhook } from '../notifications/webhook-target';
import { MessageMeta } from '../queues/customer-messages';
import { QueueEvents } from '../queues/queue-events';
import { QueueStore } from '../queues/queue-store';
import { QueueKind } from '../queues/queue.entity';
import { CustomerTopics } from './customer-topics';
import { effectivePolicy, nextTry } from './delivery-policy';
import { allowance, nextInPace, pacedUntil, shareOut } from './delivery-shares';
import { subscriptionArn, topicArn } from './sns-attributes';
import { DeliveryMeta } from './subscription-confirmations';
import { queuesNamed } from './topic-endpoints';
import { TopicQueues } from './topic-queues';
import { TopicRequestCounts } from './topic-request-counts.service';

/** How many requests one backend makes at once, and of those how many to one host. */
const AT_ONCE = 50;
const AT_ONCE_PER_HOST = 10;
/** How long an address has to answer: SNS's fifteen seconds. */
const ANSWER_MS = 15_000;
/** How long a message is a backend's once it took it: past any answer, so that no other posts it meanwhile. */
const LEASE_MS = 60_000;
/** How often a backend looks for what is due, when nothing wakes it; and for the subscriptions no address confirmed in time. */
const LOOK_MS = 1000;
const TIDY_MS = 60_000;
/** The most addresses one look goes through, those that wait the longest first. */
const MOST_ADDRESSES = 500;

/** An address with messages due, as the look's SQL returns it: its subscription, and how it is delivered to. */
interface AddressRow {
  queue_id: string;
  due: number;
  account_id: string;
  subscription_id: string;
  endpoint: string;
  dead_letter_queue_arn: string | null;
  policy: string | null;
  topic_id: string;
  topic_name: string;
  topic_policy: string | null;
}

/** An address, its host and its policy read. */
type Address = AddressRow & { url: URL; policyInEffect: ReturnType<typeof effectivePolicy> };

/** A message taken to be posted, as the claim's SQL returns it. */
interface TakenRow {
  id: string;
  queue_id: string;
  message_id: string;
  body: string;
  message_group_id: string | null;
  attributes: DeliveryMeta;
  size_bytes: number;
  /** Its tries, this one included. */
  receive_count: number;
}

/** How a try went: the address has the message, it may have it at another try, or it never will. */
type Outcome = 'delivered' | 'again' | 'never';

/** What an answer says of a try, as SNS reads it: a server's failure, or that it is asked too much, may pass; any other refusal stands. */
export function outcomeOf(status: number): Outcome {
  if (status >= 200 && status < 300) return 'delivered';
  return status === 429 || status >= 500 ? 'again' : 'never';
}

/** What a request to an address says of its message, in SNS's headers. */
export function headersOf(arn: string, subscription: string, { message_id: id, attributes: { type, raw } }: Pick<TakenRow, 'message_id' | 'attributes'>, contentType: string): Record<string, string> {
  return {
    'x-amz-sns-message-type': type,
    'x-amz-sns-message-id': id,
    'x-amz-sns-topic-arn': arn,
    // One that isn't confirmed has no ARN to show yet.
    ...(type === 'SubscriptionConfirmation' ? {} : { 'x-amz-sns-subscription-arn': subscription }),
    ...(raw ? { 'x-amz-sns-rawdelivery': 'true' } : {}),
    // The policy's type is for the topic's messages: what FF asks is always SNS's JSON, in text.
    'content-type': type === 'Notification' ? contentType : 'text/plain; charset=UTF-8',
    'user-agent': 'Amazon Simple Notification Service Agent',
    'accept-encoding': 'gzip,deflate',
  };
}

/**
 * Posts topics' messages to the addresses subscribed to them (ADR 0021), as
 * SNS does. Each waits in its subscription's own queue: a backend takes those
 * due, one from each address in turn, for longer than an address has to
 * answer, so that no two post one at once and a backend that stops leaves its
 * own to another. What an address fails is tried again as its delivery policy
 * says, which is read at each try; once it has had every try, or its answer is
 * final, it goes to the subscription's dead-letter queue, or is lost. A
 * message may come twice, as on SNS: its ID says so. Requests go to the
 * internet alone, to the address that was checked (resolveWebhook).
 */
@Injectable()
export class AddressDeliveries implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AddressDeliveries.name);
  private readonly region: string;
  private readonly allowPrivate: boolean;
  private readonly underWay = new Set<Promise<void>>();
  /** How many requests are open to each host. */
  private readonly open = new Map<string, number>();
  private timers: NodeJS.Timeout[] = [];
  /** The look for an address whose rate lets it have its next message before the next one. */
  private paced?: NodeJS.Timeout;
  private stopListening?: () => void;
  private looking?: Promise<void>;
  /** Whether something came while this backend looked, which that look may have missed. */
  private again = false;
  private stopped = false;

  /** What posts a request: another in the tests. */
  post = postWebhook;

  constructor(
    private readonly dataSource: DataSource,
    private readonly store: QueueStore,
    private readonly events: QueueEvents,
    private readonly topics: CustomerTopics,
    private readonly topicQueues: TopicQueues,
    private readonly counts: TopicRequestCounts,
    config: ConfigService,
  ) {
    this.region = config.getOrThrow<{ region: string }>('sns').region;
    this.allowPrivate = config.getOrThrow<{ allowPrivate: boolean }>('notifications').allowPrivate;
  }

  onModuleInit(): void {
    this.timers = [setInterval(() => void this.look(), LOOK_MS), setInterval(() => void this.tidy(), TIDY_MS)];
    for (const timer of this.timers) timer.unref();
    this.stopListening = this.events.onDelivery(() => void this.look());
  }

  /** The requests under way end, and what they did is kept. */
  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers) clearInterval(timer);
    clearTimeout(this.paced);
    this.stopListening?.();
    await this.settled();
  }

  /** Once every message this backend took has been posted, and what became of it kept. */
  async settled(): Promise<void> {
    await this.looking;
    while (this.underWay.size > 0) await Promise.all(this.underWay);
  }

  /** Takes what is due and posts it, as far as there is room. */
  look(now?: Date): Promise<void> {
    if (this.looking) this.again = true;
    this.looking ??= this.takeAll(now)
      .catch((error: unknown) => this.logger.warn(`Could not look for topics' messages to post; the next look tries again: ${describeError(error)}`))
      .finally(() => (this.looking = undefined));
    return this.looking;
  }

  /** Deletes the subscriptions whose addresses had their two days to answer. */
  async tidy(now = new Date()): Promise<void> {
    await this.topics
      .removeUnconfirmed(now)
      .catch((error: unknown) => this.logger.warn(`Could not delete the subscriptions no address confirmed; the next minute tries again: ${describeError(error)}`));
  }

  private async takeAll(now?: Date): Promise<void> {
    do {
      this.again = false;
      await this.take(now ?? new Date());
    } while (this.again && !this.stopped);
  }

  private async take(now: Date): Promise<void> {
    const room = AT_ONCE - this.underWay.size;
    if (this.stopped || room <= 0) return;
    const addresses = await this.addressesDue(now);
    const waiting = [...addresses.values()].map(({ queue_id: id, due, url: { host } }) => ({ id, host, due }));
    const shares = shareOut(waiting, room, (host) => AT_ONCE_PER_HOST - (this.open.get(host) ?? 0));
    if (shares.size === 0) return;
    for (const message of await this.claim(addresses, shares, now)) this.begin(addresses.get(message.queue_id) as Address, message);
  }

  /** The addresses with messages due, by their queues, that of the message that waits the longest first; those that have used their rate left out. */
  private async addressesDue(now: Date): Promise<Map<string, Address>> {
    const rows = await this.dataSource.query<AddressRow[]>(
      `SELECT q."id" AS "queue_id", d."due", q."account_id", s."id" AS "subscription_id", s."endpoint", s."dead_letter_queue_arn", s."delivery_policy" AS "policy",
              t."id" AS "topic_id", t."name" AS "topic_name", t."delivery_policy" AS "topic_policy"
         FROM "queues" q
         JOIN "accounts" a ON a."id" = q."account_id" AND a."status" = $2 AND a."storage_disabled_at" IS NULL
         JOIN "topic_subscriptions" s ON s."id" = q."subscription_id" AND (s."paced_until" IS NULL OR s."paced_until" <= $1)
         JOIN "topics" t ON t."id" = s."topic_id"
         JOIN LATERAL (
           SELECT count(*)::int AS "due", min(m."visible_at") AS "since"
             FROM (SELECT "visible_at" FROM "queue_messages" WHERE "queue_id" = q."id" AND "visible_at" <= $1 AND "expires_at" > $1 ORDER BY "visible_at", "id" LIMIT $3) m) d ON d."due" > 0
        WHERE q."kind" = $4
        ORDER BY d."since", q."id" LIMIT $5`,
      [now, AccountStatus.ACTIVE, AT_ONCE_PER_HOST, QueueKind.SUBSCRIPTION, MOST_ADDRESSES],
    );
    return new Map(rows.map((row) => [row.queue_id, { ...row, url: new URL(row.endpoint), policyInEffect: effectivePolicy(row.policy, row.topic_policy) }]));
  }

  /** Takes each address's share of its messages, within its rate: each is hidden from every other look for its lease, and its tries counted. */
  private claim(addresses: ReadonlyMap<string, Address>, shares: ReadonlyMap<string, number>, now: Date): Promise<TakenRow[]> {
    return this.dataSource.transaction(async (manager) => {
      const rates = await this.ratesOf(manager, [...shares.keys()].map((queueId) => addresses.get(queueId) as Address));
      const most = new Map(
        [...shares].map(([queueId, share]) => {
          const rate = rates.get(queueId);
          return [queueId, rate === undefined ? share : rate === null ? 0 : Math.min(share, allowance(rate.until, rate.perSecond, now))] as const;
        }),
      );
      const [taken] = await manager.query<[TakenRow[], number]>(
        `WITH "due" AS MATERIALIZED (
           SELECT m."id" FROM unnest($2::uuid[], $3::integer[]) AS a ("queue_id", "most")
            CROSS JOIN LATERAL (
              SELECT "id" FROM "queue_messages" WHERE "queue_id" = a."queue_id" AND "visible_at" <= $1 AND "expires_at" > $1
               ORDER BY "visible_at", "id" LIMIT a."most" FOR UPDATE SKIP LOCKED) m)
         UPDATE "queue_messages" m
            SET "receive_count" = m."receive_count" + 1, "first_received_at" = coalesce(m."first_received_at", $1), "visible_at" = $4
           FROM "due" d WHERE m."id" = d."id"
        RETURNING m."id", m."queue_id", m."message_id", m."body", m."message_group_id", m."attributes", m."size_bytes", m."receive_count"`,
        [now, [...most.keys()], [...most.values()], new Date(now.getTime() + LEASE_MS)],
      );
      for (const [queueId, rate] of rates) {
        if (!rate) continue;
        const count = taken.filter((message) => message.queue_id === queueId).length;
        const until = count > 0 ? pacedUntil(rate.until, rate.perSecond, count, now) : rate.until;
        if (count > 0) await manager.query('UPDATE "topic_subscriptions" SET "paced_until" = $2 WHERE "id" = $1', [(addresses.get(queueId) as Address).subscription_id, until]);
        if (until) this.lookAt(nextInPace(until, rate.perSecond));
      }
      return taken;
    });
  }

  /** The rate of each address that has one, by its queue, its row this transaction's; null for one whose row another backend has, and which waits for its next turn. */
  private async ratesOf(manager: EntityManager, addresses: readonly Address[]): Promise<Map<string, { perSecond: number; until: Date | null } | null>> {
    const paced = addresses.filter(({ policyInEffect }) => policyInEffect.throttlePolicy);
    if (paced.length === 0) return new Map();
    const rows = await manager.query<Array<{ id: string; paced_until: Date | null }>>(
      'SELECT "id", "paced_until" FROM "topic_subscriptions" WHERE "id" = ANY($1) ORDER BY "id" FOR NO KEY UPDATE SKIP LOCKED',
      [paced.map(({ subscription_id: id }) => id)],
    );
    const held = new Map(rows.map(({ id, paced_until: until }) => [id, until]));
    return new Map(
      paced.map(({ queue_id: queueId, subscription_id: id, policyInEffect: { throttlePolicy } }) => {
        const until = held.get(id);
        return [queueId, until === undefined || !throttlePolicy ? null : { perSecond: throttlePolicy.maxReceivesPerSecond, until }] as const;
      }),
    );
  }

  /** Looks again once an address may be sent its next message, when that is before the next look. */
  private lookAt(time: Date): void {
    const ms = time.getTime() - Date.now();
    if (this.timers.length === 0 || this.stopped || ms >= LOOK_MS) return;
    clearTimeout(this.paced);
    this.paced = setTimeout(() => void this.look(), Math.max(1, ms));
    this.paced.unref();
  }

  /** Posts a message, its host's request open meanwhile; once done, there is room for another. */
  private begin(address: Address, message: TakenRow): void {
    const { host } = address.url;
    this.open.set(host, (this.open.get(host) ?? 0) + 1);
    const work = this.deliver(address, message)
      .catch((error: unknown) => this.logger.warn(`Could not keep what became of a topic's message to an address, which is posted again in ${LEASE_MS / 1000} s: ${describeError(error)}`))
      .finally(() => {
        this.underWay.delete(work);
        const left = (this.open.get(host) ?? 1) - 1;
        if (left === 0) this.open.delete(host);
        else this.open.set(host, left);
        // Started, and not in a test that looks by itself.
        if (this.timers.length > 0 && !this.stopped) void this.look();
      });
    this.underWay.add(work);
  }

  /** Posts the message, and keeps what became of it: unless another has taken it since, or it is there no more, its subscription gone. */
  private async deliver(address: Address, message: TakenRow): Promise<void> {
    const outcome = await this.try(address, message);
    const claimed = { id: message.id, receiveCount: message.receive_count };
    const isNotification = message.attributes.type === 'Notification';
    const topic = { id: address.topic_id, accountId: address.account_id, name: address.topic_name };
    if (outcome === 'delivered') {
      if ((await this.store.deleteEvent(claimed)) && isNotification) this.counts.count({ topic, delivered: 1 });
      return;
    }
    const next = outcome === 'again' ? nextTry(address.policyInEffect, message.receive_count, new Date()) : null;
    let redriven = 0;
    const kept = next
      ? await this.store.retryEvent(claimed, next, { ...message.attributes })
      : await this.store.deleteEventAnd(claimed, async (manager) => void (redriven = isNotification ? await this.redrive(manager, address, message) : 0));
    // Each try that fails counts, as on SNS.
    if (kept && isNotification) this.counts.count({ topic, failed: 1, redriven });
  }

  /** One request to the address, and what its answer says. */
  private async try({ url, topic_name: topic, account_id: accountId, subscription_id: id, policyInEffect }: Address, message: TakenRow): Promise<Outcome> {
    const target = await resolveWebhook(url, this.allowPrivate);
    if ('problem' in target) return target.blocked ? 'never' : 'again';
    const arn = topicArn(this.region, accountId, topic);
    const headers = headersOf(arn, subscriptionArn(arn, id), message, policyInEffect.requestPolicy.headerContentType);
    try {
      return outcomeOf(await this.post({ url, ...target, headers, body: message.body, timeoutMs: ANSWER_MS }));
    } catch {
      // No answer: it can't be reached, took too long, or its certificate is no good.
      return 'again';
    }
  }

  /** Writes a message that can't be delivered to its subscription's dead-letter queue, as a new one; answers how many it wrote, none without such a queue. */
  private async redrive(manager: EntityManager, { account_id: accountId, dead_letter_queue_arn: arn }: Address, message: TakenRow): Promise<number> {
    const queue = arn === null ? undefined : (await queuesNamed(accountId, [arn], manager)).get(arn);
    if (!queue) return 0;
    // What a customer's queue keeps of a message: not what told the worker how to post it.
    const { senderId, messageAttributes, systemAttributes } = message.attributes;
    const meta: MessageMeta = { senderId, messageAttributes, systemAttributes };
    const sent = {
      messageId: randomUUID(),
      body: message.body,
      ...(message.message_group_id === null ? {} : { messageGroupId: message.message_group_id }),
      meta,
      sizeBytes: message.size_bytes,
      delaySeconds: queue.delaySeconds,
    };
    await this.topicQueues.send(new Map([[queue, [sent]]]), new Date(), manager);
    return 1;
  }
}
