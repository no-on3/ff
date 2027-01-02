import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager, Not } from 'typeorm';
import { AuditService } from '../audit/audit.service';
import { Cache, CacheStatus } from '../caches/cache.entity';
import { Database } from '../databases/database.entity';
import { Function } from '../functions/entities/function.entity';
import { webhookUrlProblem } from '../notifications/webhook-target';
import { Queue, QueueKind } from '../queues/queue.entity';
import { Bucket } from '../storage/bucket.entity';
import { Topic } from '../topics/topic.entity';
import { Alarm } from './alarm.entity';
import { NAMED, namesOf } from './alarm-names';
import { AlarmRule, FIFO_QUEUE_METRICS, MAX_ALARMS, WatchedKind, alarmProblem } from './alarm-rules';
import { AlarmDto, AlarmView } from './alarms.dto';
import { functionNotFound } from '../functions/function-not-found';
import { qualifierText, routeNamed } from '../functions/qualifier';

export const alarmView = (alarm: Alarm): AlarmView => ({
  id: alarm.id,
  name: alarm.name,
  functionId: alarm.functionId,
  ...namesOf(alarm),
  resource: alarm.resource,
  executedVersion: alarm.executedVersion,
  metric: alarm.metric,
  statistic: alarm.statistic,
  period: alarm.period,
  comparison: alarm.comparison,
  threshold: alarm.threshold,
  evaluationPeriods: alarm.evaluationPeriods,
  datapointsToAlarm: alarm.datapointsToAlarm,
  treatMissingData: alarm.treatMissingData,
  actions: alarm.actions,
  state: alarm.state,
  stateReason: alarm.stateReason,
  stateChangedAt: alarm.stateChangedAt,
  evaluatedAt: alarm.evaluatedAt,
  createdAt: alarm.createdAt,
  updatedAt: alarm.updatedAt,
});

/** What a request names by its name, where the alarm keeps an ID. */
type Names = Pick<AlarmDto, 'bucketName' | 'queueName' | 'cacheName' | 'topicName'>;

/** What an alarm is: the rule, its name and its actions; a bucket, a queue, a cache or a topic by its ID, once its name is found. */
type AlarmDefinition = Pick<
  Alarm,
  | 'name'
  | 'functionId'
  | 'databaseId'
  | 'bucketId'
  | 'queueId'
  | 'cacheId'
  | 'topicId'
  | 'resource'
  | 'executedVersion'
  | 'metric'
  | 'statistic'
  | 'period'
  | 'comparison'
  | 'threshold'
  | 'evaluationPeriods'
  | 'datapointsToAlarm'
  | 'treatMissingData'
  | 'actions'
>;

/** An alarm's definition, from the request; the bucket's, the queue's, the cache's or the topic's ID comes once its name is found (AlarmsService.check). */
function definition(dto: AlarmDto): AlarmDefinition {
  return {
    name: dto.name.trim(),
    functionId: dto.functionId ?? null,
    databaseId: dto.databaseId ?? null,
    bucketId: null,
    queueId: null,
    cacheId: null,
    topicId: null,
    resource: dto.resource ?? null,
    executedVersion: dto.executedVersion ?? null,
    metric: dto.metric,
    statistic: dto.statistic,
    period: dto.period,
    comparison: dto.comparison,
    threshold: dto.threshold,
    evaluationPeriods: dto.evaluationPeriods,
    datapointsToAlarm: dto.datapointsToAlarm,
    treatMissingData: dto.treatMissingData ?? 'missing',
    actions: { email: dto.actions.email, webhookUrls: dto.actions.webhookUrls.map((url) => url.trim()) },
  };
}

/** The account's alarms: GET, POST, PUT and DELETE /alarms. Each change is in its audit log. */
@Injectable()
export class AlarmsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  async list(accountId: string): Promise<AlarmView[]> {
    const alarms = await this.dataSource.getRepository(Alarm).find({ where: { accountId }, relations: NAMED, order: { createdAt: 'ASC', id: 'ASC' } });
    return alarms.map(alarmView);
  }

  async get(accountId: string, id: string): Promise<AlarmView> {
    return alarmView(await this.find(this.dataSource.manager, accountId, id));
  }

  /** A new alarm, judged at the next evaluation; at most 50 per account. */
  async create(accountId: string, dto: AlarmDto): Promise<AlarmView> {
    const alarm = definition(dto);
    return this.dataSource.transaction(async (manager) => {
      Object.assign(alarm, await this.check(manager, accountId, alarm, dto));
      // The account's row, locked: two creates at once can't both take the last place.
      await manager.query(`SELECT 1 FROM "accounts" WHERE "id" = $1 FOR UPDATE`, [accountId]);
      if ((await manager.getRepository(Alarm).countBy({ accountId })) >= MAX_ALARMS) throw new BadRequestException(`An account has at most ${MAX_ALARMS} alarms`);
      const saved = await manager.getRepository(Alarm).save({ ...alarm, accountId });
      await this.audit.record({ accountId, action: 'alarm.create', resource: `alarm:${saved.id}`, details: { ...alarm } }, manager);
      return alarmView(await this.find(manager, accountId, saved.id));
    });
  }

  /** The alarm, replaced; its state stays until the next evaluation, which comes at once. */
  async update(accountId: string, id: string, dto: AlarmDto): Promise<AlarmView> {
    const alarm = definition(dto);
    return this.dataSource.transaction(async (manager) => {
      const before = await this.find(manager, accountId, id, true);
      Object.assign(alarm, await this.check(manager, accountId, alarm, dto, before));
      await manager.getRepository(Alarm).update({ id, accountId }, { ...alarm, evaluatedAt: null });
      const changes = Object.fromEntries(
        Object.entries(alarm)
          .filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(before[key as keyof Alarm]))
          .map(([key, value]) => [key, { from: before[key as keyof Alarm], to: value }]),
      );
      await this.audit.record({ accountId, action: 'alarm.update', resource: `alarm:${id}`, details: { name: alarm.name, changes } }, manager);
      return alarmView(await this.find(manager, accountId, id));
    });
  }

  async remove(accountId: string, id: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const alarm = await this.find(manager, accountId, id, true);
      await manager.getRepository(Alarm).delete({ id, accountId });
      await this.audit.record({ accountId, action: 'alarm.delete', resource: `alarm:${id}`, details: { name: alarm.name, metric: alarm.metric } }, manager);
    });
  }

  /** The account's alarm, with its bucket, queue, cache and topic; locked, without them, as a row locked can't be read with an outer join. */
  private async find(manager: EntityManager, accountId: string, id: string, lock = false): Promise<Alarm> {
    const alarm = await manager
      .getRepository(Alarm)
      .findOne({ where: { id, accountId }, ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : { relations: NAMED }) });
    if (!alarm) throw new NotFoundException(`Alarm ${id} not found`);
    return alarm;
  }

  /**
   * The rule's own problems, a function, database, bucket, queue, cache or
   * topic the account doesn't have, an alias or a version its function hasn't, and
   * a webhook URL the notifications wouldn't take. Answers the IDs of the
   * bucket, the queue, the cache and the topic it names, if it names one.
   */
  private async check(
    manager: EntityManager,
    accountId: string,
    alarm: AlarmRule & { actions: { webhookUrls: string[] } },
    names: Names,
    before?: Pick<Alarm, 'functionId' | 'resource' | 'executedVersion'>,
  ): Promise<Pick<Alarm, 'bucketId' | 'queueId' | 'cacheId' | 'topicId'>> {
    const { bucketName = null, queueName = null, cacheName = null, topicName = null } = names;
    const problem = alarmProblem({ ...alarm, bucketId: bucketName, queueId: queueName, cacheId: cacheName, topicId: topicName }) ?? alarm.actions.webhookUrls.map(webhookUrlProblem).find(Boolean);
    if (problem) throw new BadRequestException(problem);
    if (alarm.functionId && !(await manager.getRepository(Function).existsBy({ id: alarm.functionId, accountId }))) {
      throw functionNotFound(alarm.functionId);
    }
    if (alarm.functionId) {
      // Checked when named anew: an alias or a version deleted since keeps the alarm watching its calls, which then are none.
      const same = before?.functionId === alarm.functionId;
      for (const [field, named] of [
        ['resource', alarm.resource],
        ['executedVersion', alarm.executedVersion],
      ] as const) {
        if (named === null || (same && before?.[field] === named)) continue;
        if (!(await routeNamed(manager, alarm.functionId, named))) throw new BadRequestException(`${field}: the function has no ${qualifierText(named)}`);
      }
    }
    if (alarm.databaseId && !(await manager.getRepository(Database).existsBy({ id: alarm.databaseId, accountId }))) {
      throw new NotFoundException(`Database ${alarm.databaseId} not found`);
    }
    /** The account's one of that name, or null when none is named. */
    const named = async <T>(kind: WatchedKind, name: string | null, find: (name: string) => Promise<T | null>): Promise<T | null> => {
      if (!name) return null;
      const found = await find(name);
      if (!found) throw new NotFoundException(`The account has no ${kind} ${name}`);
      return found;
    };
    const bucket = await named('bucket', bucketName, (name) => manager.getRepository(Bucket).findOne({ where: { name, accountId }, select: { id: true } }));
    const queue = await named('queue', queueName, (name) =>
      manager.getRepository(Queue).findOne({ where: { name, accountId, kind: QueueKind.CUSTOMER }, select: { id: true, fifo: true } }),
    );
    if (queue && !queue.fifo && FIFO_QUEUE_METRICS.includes(alarm.metric)) throw new BadRequestException(`${alarm.metric} is a FIFO queue's: ${queueName} is a standard one`);
    const cache = await named('cache', cacheName, (name) =>
      manager.getRepository(Cache).findOne({ where: { name, accountId, status: Not(CacheStatus.DELETING) }, select: { id: true } }),
    );
    const topic = await named('topic', topicName, (name) => manager.getRepository(Topic).findOne({ where: { name, accountId }, select: { id: true } }));
    return { bucketId: bucket?.id ?? null, queueId: queue?.id ?? null, cacheId: cache?.id ?? null, topicId: topic?.id ?? null };
  }
}
