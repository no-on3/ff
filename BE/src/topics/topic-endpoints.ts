/**
 * What a topic's subscriptions name, as the account has it when a message is
 * published: its queues and its functions, by their ARNs, and the queue where
 * an address's messages wait. A subscription stays when its queue or its
 * function is deleted, and reaches the next one of that name. Each found is
 * held until the transaction ends, so that none goes between this look and the
 * write.
 */
import { EntityManager, In } from 'typeorm';
import { parseFunctionArn } from '../functions/arns';
import { Function } from '../functions/entities/function.entity';
import { hasQualifier } from '../functions/qualifier';
import { Queue, QueueKind } from '../queues/queue.entity';
import { parseQueueArn } from '../queues/sqs-attributes';

/** A function a subscription names, and the version or the alias it names of it, none for $LATEST. */
export interface SubscribedFunction {
  fn: Pick<Function, 'id' | 'accountId'>;
  qualifier?: string;
}

/** What these ARNs name, by each, those that are ARNs of the kind. */
function namedBy<Named>(arns: readonly string[], parse: (arn: string) => Named | undefined): Map<string, Named> {
  const named = new Map<string, Named>();
  for (const arn of arns) {
    const parsed = parse(arn);
    if (parsed) named.set(arn, parsed);
  }
  return named;
}

/** The queues of these ARNs, those the account has. */
export async function queuesNamed(accountId: string, arns: readonly string[], manager: EntityManager): Promise<Map<string, Queue>> {
  const named = namedBy(arns, parseQueueArn);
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

/** The functions of these ARNs, those the account has, with the version or the alias each names. */
export async function functionsNamed(accountId: string, arns: readonly string[], manager: EntityManager): Promise<Map<string, SubscribedFunction>> {
  const named = namedBy(arns, parseFunctionArn);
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

/** The queues where the messages of these subscriptions' addresses wait, by the subscription's ID. */
export async function addressQueues(subscriptionIds: readonly string[], manager: EntityManager): Promise<Map<string, Queue>> {
  if (subscriptionIds.length === 0) return new Map();
  const queues = await manager.find(Queue, {
    where: { kind: QueueKind.SUBSCRIPTION, subscriptionId: In([...subscriptionIds]) },
    order: { id: 'ASC' },
    lock: { mode: 'for_key_share' },
  });
  return new Map(queues.map((queue) => [queue.subscriptionId as string, queue]));
}
