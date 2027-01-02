import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, LessThan, QueryDeepPartialEntity, Repository } from 'typeorm';
import { describeError } from '../common/describe-error';
import { likeLiteral } from '../common/like';
import { Actor, currentRequest } from '../common/request-context';
import { AuditEntry } from './audit-entry.entity';

/** Every action the audit log records (P-17). Credit and the other /admin actions come with their tasks. */
export type AuditAction =
  | 'account.create'
  | 'account.update'
  | 'account.plan'
  | 'account.approve'
  | 'account.reject'
  | 'account.suspend'
  | 'account.reactivate'
  | 'account.close'
  // FF deleted a closed account's functions, their history and logs, once its notice period had passed.
  | 'account.data_delete'
  // An operator looked at a customer's data, for a reason: a function's code, a call's input and output, its logs.
  | 'support.view_code'
  | 'support.view_invocation'
  | 'support.view_logs'
  | 'account.egress'
  // An operator's change to an account's mail: out of the sandbox, paused, its standing cleared.
  | 'account.email'
  // An operator turned the account's databases, buckets, queues and topics off, or on again.
  | 'account.storage'
  | 'function.create'
  | 'function.update'
  | 'function.delete'
  | 'function.scaling'
  // A function's tags, as AWS's: put (a key there taking its new value), removed by key.
  | 'function.tag'
  | 'function.untag'
  // A statement of Lambda's permissions, kept without effect: added to a policy by its ID, and removed.
  | 'function.add_permission'
  | 'function.remove_permission'
  // A function's version, as Lambda's: published with its number and code, and deleted.
  | 'function.publish'
  | 'version.delete'
  // A function's alias, as Lambda's: made, pointed elsewhere, and deleted.
  | 'alias.create'
  | 'alias.update'
  | 'alias.delete'
  // A function's settings for its asynchronous calls, as Lambda's EventInvokeConfig: set, deleted.
  | 'event_invoke_config.put'
  | 'event_invoke_config.delete'
  // A function reading a queue, as Lambda's event source mapping: made, changed (its batches, enabled or not), deleted.
  | 'event_source.create'
  | 'event_source.update'
  | 'event_source.delete'
  // A function's package, uploaded: its SHA-256 and its sizes, once per account and package.
  | 'package.upload'
  // A function's URL, its public address: given, changed, taken away.
  | 'function_url.create'
  | 'function_url.update'
  | 'function_url.delete'
  // A customer's own domain for a function's URL: added, proved by DNS, no longer proved, removed.
  | 'custom_domain.add'
  | 'custom_domain.verify'
  | 'custom_domain.unverify'
  | 'custom_domain.remove'
  // A function's schedule: made, changed (enabled, disabled, its expression…), deleted.
  | 'schedule.create'
  | 'schedule.update'
  | 'schedule.delete'
  // A customer's database: made, its password changed, deleted (ADR 0008).
  | 'database.create'
  | 'database.password'
  | 'database.delete'
  // A customer's cache: made, its password changed, deleted (ADR 0013).
  | 'cache.create'
  | 'cache.password'
  | 'cache.delete'
  // Customers' mail (ADR 0012): a domain or an address to send from, made, proved and deleted. An address put on the
  // account's suppression list by it, or taken off. Its sending reviewed, then stopped, past SES's rates.
  | 'email.identity.create'
  | 'email.identity.verify'
  | 'email.identity.delete'
  | 'email.suppression.put'
  | 'email.suppression.delete'
  | 'email.sending.enforce'
  // A customer's bucket, made and deleted, and an access key to the account's buckets, made and revoked (ADR 0009).
  | 'bucket.create'
  | 'bucket.delete'
  // A bucket's notification configuration, set whole, through the S3 front door or FF's API.
  | 'bucket.notifications'
  // A bucket's website configuration, set whole or removed, through the S3 front door or FF's API: it makes the bucket a site.
  | 'bucket.website'
  // A bucket's policy and its public access block, as S3's, set whole or removed through the S3 front door, kept without effect.
  | 'bucket.policy'
  | 'bucket.public_access_block'
  // A bucket's tags, as S3's: replaced whole, or all removed, through the S3 front door.
  | 'bucket.tag'
  | 'bucket.untag'
  // A deploy's own key to a bucket, for an hour: `ff sites deploy` signs its uploads with it.
  | 'bucket.deploy_key'
  | 'storage_key.create'
  | 'storage_key.delete'
  // A customer's queue, made, changed, purged and deleted through FF's API or the SQS endpoint's (ADR 0010).
  | 'queue.create'
  | 'queue.update'
  // A permission, a statement of its policy, kept without effect.
  | 'queue.add_permission'
  | 'queue.remove_permission'
  | 'queue.purge'
  | 'queue.start_move_task'
  | 'queue.cancel_move_task'
  | 'queue.delete'
  // A queue's tags, as SQS's: put and removed by key, through the SQS endpoint.
  | 'queue.tag'
  | 'queue.untag'
  // A customer's topic (ADR 0021), made, changed and deleted; its policy's statements, kept without effect; its tags; and
  // its subscriptions.
  | 'topic.create'
  | 'topic.update'
  | 'topic.add_permission'
  | 'topic.remove_permission'
  | 'topic.delete'
  | 'topic.tag'
  | 'topic.untag'
  | 'topic.subscribe'
  | 'topic.confirm_subscription'
  | 'topic.update_subscription'
  | 'topic.unsubscribe'
  // A stack (ADR 0016), put as a deploy left it, or forgotten: what it made stays.
  | 'stack.put'
  | 'stack.delete'
  | 'api_key.create'
  | 'api_key.revoke'
  | 'member.invite'
  | 'member.invitation_cancel'
  | 'member.join'
  | 'member.role'
  | 'member.remove'
  | 'settings.update'
  | 'price_book.create'
  | 'price_book.delete'
  | 'plan.create'
  | 'plan.update'
  | 'billing.alerts'
  | 'billing.pro_forma'
  | 'billing.pro_forma_cancel'
  | 'payment.record'
  | 'payment.withholding'
  | 'payment.cancel'
  | 'invoice.issue'
  | 'invoice.credit_note'
  | 'credit.promo'
  | 'credit.adjustment'
  // An owner rotated the secret the account's webhooks are signed with; a member sent a test notification.
  | 'webhook_secret.rotate'
  | 'notification.test'
  | 'alarm.create'
  | 'alarm.update'
  | 'alarm.delete';

export interface AuditEvent {
  /** null for an action on no account. */
  accountId: string | null;
  action: AuditAction;
  resource?: string;
  details?: Record<string, unknown>;
  /** By default, the request's caller; outside a request, FF itself. */
  actor?: Actor;
  /** By default, the request's address. */
  ip?: string;
  /** By default, the request's ID. */
  requestId?: string;
}

/** The actor of what FF does on its own: timers, jobs. */
export const SYSTEM: Actor = { id: 'system', label: 'FF' };

/** Which operator actions GET /admin/audit-log lists (P-76): every given part must match. */
export interface OperatorActionFilter {
  /** Part of the operator's e-mail, in any case. */
  operator?: string;
  accountId?: string;
  action?: string;
  /** From this instant, included. */
  from?: Date;
  /** Until this instant, excluded. */
  to?: Date;
}

/** The actor of every operator action: operator:<Keycloak ID> (P-70). */
export const OPERATOR_ACTOR = 'operator:';

/** The actions that set an account's status: its creation (pending), then each operator's change (P-71). */
export const STATUS_ACTIONS: AuditAction[] = ['account.create', 'account.approve', 'account.reject', 'account.suspend', 'account.reactivate', 'account.close'];

/**
 * An entry as the account's owners see it (P-71): an operator's action on
 * their account is FF's, without the operator's ID, e-mail or address. The
 * action, the reason and what changed stay.
 */
export function asCustomerSees(entry: AuditEntry): AuditEntry {
  if (!entry.actor.startsWith(OPERATOR_ACTOR)) return entry;
  return { ...entry, actor: 'operator', actorLabel: 'FF', ip: null };
}

export interface AuditPage {
  entries: AuditEntry[];
  /** The `before` of the next page, older; null on the last one. */
  next: string | null;
}

/**
 * The audit log (client-readiness plan, P-17): who changed what in an
 * account, when, and from where. The services record each change as they
 * make it; the request context gives the caller, the address and the
 * request's ID.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(@InjectRepository(AuditEntry) private readonly entries: Repository<AuditEntry>) {}

  /**
   * Records an event. Through `manager`, in the caller's transaction, so the
   * change and its record stand or fall together. Without one, on its own: a
   * failure is logged as an error, and not thrown, since the change is made.
   */
  async record(event: AuditEvent, manager?: EntityManager): Promise<void> {
    const context = currentRequest();
    const actor = event.actor ?? context?.actor ?? SYSTEM;
    // TypeORM's partial type can't follow a free-form jsonb column: the entity says what it holds.
    const row = {
      accountId: event.accountId,
      actor: actor.id,
      actorLabel: actor.label,
      action: event.action,
      resource: event.resource ?? null,
      ip: event.ip ?? context?.ip ?? null,
      requestId: event.requestId ?? context?.requestId ?? null,
      details: event.details ?? null,
    } as QueryDeepPartialEntity<AuditEntry>;
    if (manager) {
      await manager.insert(AuditEntry, row);
      return;
    }
    try {
      await this.entries.insert(row);
    } catch (error) {
      this.logger.error(`Could not record ${event.action} on ${event.resource ?? `account ${event.accountId}`}: ${describeError(error)}`);
    }
  }

  /** GET /admin/audit-log (P-76): the operators' actions, newest first, a page at a time. */
  async operatorActions(filter: OperatorActionFilter, { limit, before }: { limit: number; before?: string }): Promise<AuditPage> {
    const query = this.operatorQuery(filter).orderBy('entry.id', 'DESC').take(limit + 1);
    if (before) query.andWhere('entry.id < :before', { before });
    const entries = await query.getMany();
    const more = entries.length > limit;
    return { entries: entries.slice(0, limit), next: more ? entries[limit - 1].id : null };
  }

  /** The same actions for an export: the newest `cap` of them, and whether there were more. */
  async operatorActionsForExport(filter: OperatorActionFilter, cap: number): Promise<{ entries: AuditEntry[]; truncated: boolean }> {
    const entries = await this.operatorQuery(filter).orderBy('entry.id', 'DESC').take(cap + 1).getMany();
    return { entries: entries.slice(0, cap), truncated: entries.length > cap };
  }

  private operatorQuery(filter: OperatorActionFilter) {
    const query = this.entries.createQueryBuilder('entry').where('entry.actor LIKE :actor', { actor: `${OPERATOR_ACTOR}%` });
    if (filter.operator) query.andWhere(`entry.actorLabel ILIKE :operator ESCAPE '\\'`, { operator: `%${likeLiteral(filter.operator)}%` });
    if (filter.accountId) query.andWhere('entry.accountId = :accountId', { accountId: filter.accountId });
    if (filter.action) query.andWhere('entry.action = :action', { action: filter.action });
    if (filter.from) query.andWhere('entry.at >= :from', { from: filter.from });
    if (filter.to) query.andWhere('entry.at < :to', { to: filter.to });
    return query;
  }

  /** An account's status changes, oldest first: its creation, then each operator's change (P-71). */
  statusHistory(accountId: string): Promise<AuditEntry[]> {
    return this.entries.find({ where: { accountId, action: In(STATUS_ACTIONS) }, order: { id: 'ASC' } });
  }

  /** GET /audit-log: an account's entries, newest first, a page at a time. */
  async list(accountId: string, { limit, before }: { limit: number; before?: string }): Promise<AuditPage> {
    const entries = await this.entries.find({
      where: { accountId, ...(before ? { id: LessThan(before) } : {}) },
      order: { id: 'DESC' },
      take: limit + 1,
    });
    const more = entries.length > limit;
    return { entries: entries.slice(0, limit), next: more ? entries[limit - 1].id : null };
  }
}
