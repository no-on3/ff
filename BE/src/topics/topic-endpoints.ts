/**
 * What a topic's subscriptions name, as the account has it when a message is
 * published: its queues and its functions, by their ARNs. A subscription stays
 * when its queue or its function is deleted, and reaches the next one of that
 * name. Each found is held until the publish ends, so that none goes between
 * this look and the write.
 */
import { EntityManager, In } from 'typeorm';
import { parseFunctionArn } from '../functions/arns';
import { Function } from '../functions/entities/function.entity';
import { hasQualifier } from '../functions/qualifier';
import { Queue, QueueKind } from '../queues/queue.entity';
import { parseQueueArn } from '../queues/sqs-attributes';
import { SubscriptionProtocol, TopicSubscription } from './topic-subscription.entity';

/** A function a subscription names, and the version or the alias it names of it, none for $LATEST. */
export interface SubscribedFunction {
  fn: Pick<Function, 'id' | 'accountId'>;
  qualifier?: string;
}

/** What the subscriptions by this protocol name, by their endpoints. */
function endpointsOf<Named>(protocol: SubscriptionProtocol, subscriptions: readonly TopicSubscription[], parse: (arn: string) => Named | undefined): Map<string, Named> {
  const named = new Map<string, Named>();
  for (const { protocol: by, endpoint } of subscriptions) {
    const parsed = by === protocol ? parse(endpoint) : undefined;
    if (parsed) named.set(endpoint, parsed);
  }
  return named;
}

/** The queues the subscriptions name, those the account has. */
export async function subscribedQueues(accountId: string, subscriptions: readonly TopicSubscription[], manager: EntityManager): Promise<Map<string, Queue>> {
  const named = endpointsOf('sqs', subscriptions, parseQueueArn);
  if (named.size === 0) return new Map();
  const queues = await manager.find(Queue, {
    where: { accountId, kind: QueueKind.CUSTOMER, name: In([...named.values()].map(({ name }) => name)) },
    order: { id: 'ASC' },
    lock: { mode: 'for_key_share' },
  });
  const byName = new Map(queues.map((queue) => [queue.name, queue]));
  return new Map([...named].flatMap(([arn, { name }]) => {
    const queue = byName.get(name);
    return queue ? [[arn, queue] as const] : [];
  }));
}

/** The functions the subscriptions name, those the account has, with the version or the alias they name. */
export async function subscribedFunctions(accountId: string, subscriptions: readonly TopicSubscription[], manager: EntityManager): Promise<Map<string, SubscribedFunction>> {
  const named = endpointsOf('lambda', subscriptions, parseFunctionArn);
  if (named.size === 0) return new Map();
  const functions = await manager.find(Function, {
    where: { accountId, name: In([...named.values()].map(({ name }) => name)) },
    select: { id: true, accountId: true, name: true },
    order: { id: 'ASC' },
    lock: { mode: 'for_key_share' },
  });
  const byName = new Map(functions.map((fn) => [fn.name, fn]));
  const found = new Map<string, SubscribedFunction>();
  for (const [arn, { name, qualifier }] of named) {
    const fn = byName.get(name);
    if (fn && (await hasQualifier(manager, fn.id, qualifier))) found.set(arn, { fn, qualifier });
  }
  return found;
}
