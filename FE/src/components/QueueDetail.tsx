import React, { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { formatWhen } from '../lib/accounts';
import { apiErrorMessage } from '../lib/functions';
import {
  QUEUE_ATTRIBUTES,
  QueueForm,
  ageText,
  bytesText,
  cliCommands,
  durationText,
  endpointOf,
  nameOfQueueArn,
  ofItsType,
  policyText,
  queueAttributesBody,
  queueForm,
  queueHours,
  usedByText,
} from '../lib/queues';
import { can } from '../lib/session';
import { Alarm, Queue, QueueMetrics, ReceivedMessage, alarmsApi, queuesApi } from '../services/api';
import { useSession } from '../session/session';
import { StateBadge } from './Alarms';
import Copyable from './Copyable';
import { KeyNumber, KeyNumbers } from './KeyNumbers';
import { Page, PageHeader } from './Page';
import { Callout, Panel } from './Panel';
import { QueueDeadLetters } from './QueueDeadLetters';
import { QueueReaders } from './QueueReaders';
import StatusPill from './StatusPill';

/** A fact of how to reach it: its name, and its value in code. */
const Fact: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div className="grid gap-1 sm:grid-cols-[10rem_1fr]">
    <dt className="text-[13px] text-gray-600">{label}</dt>
    <dd className="m-0 min-w-0 break-all font-mono text-[13px] text-ink">{children}</dd>
  </div>
);

/** The hours the page shows: half a day. */
const HOURS = 12;

/** A queue's last hours, from its metrics: the most messages it held and its oldest's age, as sampled each minute, and the messages sent, received and deleted; a FIFO queue's groups in flight and its repeats too. */
const QueueHours: React.FC<{ name: string; fifo: boolean }> = ({ name, fifo }) => {
  /** undefined while loading; null when they can't be read, and the panel isn't shown. */
  const [metrics, setMetrics] = useState<QueueMetrics | null | undefined>(undefined);
  useEffect(() => {
    let current = true;
    const start = new Date(Date.now() - (HOURS - 1) * 3_600_000).toISOString();
    queuesApi
      .metrics(name, { period: 3600, start })
      .then(({ data }) => current && setMetrics(data))
      .catch(() => current && setMetrics(null));
    return () => {
      current = false;
    };
  }, [name]);
  if (metrics === null) return null;
  const hours = metrics ? queueHours(metrics, HOURS) : [];
  return (
    <Panel
      title="The last hours"
      description="Its messages as sampled each minute, the most in each hour, and those sent, received and deleted in it, as CloudWatch has SQS's metrics."
      flush
    >
      {metrics === undefined ? (
        <p className="px-5 py-4 text-[13px] text-gray-500">Loading…</p>
      ) : hours.length === 0 ? (
        <p className="px-5 py-4 text-[13px] text-gray-600">Nothing in the last {HOURS} hours: no message held, sent or received.</p>
      ) : (
        <div className="overflow-x-auto">
          {/* On a phone the table is wider than the panel: it scrolls, rather than lose its last columns. */}
          <table className="w-full text-left text-[13px]">
            <thead className="bg-gray-50/70 text-xs text-gray-500">
              <tr className="border-b border-line">
                <th scope="col" className="px-5 py-2 font-medium">Hour</th>
                <th scope="col" className="px-5 py-2 text-right font-medium whitespace-nowrap">Waiting</th>
                <th scope="col" className="px-5 py-2 text-right font-medium whitespace-nowrap">In flight</th>
                <th scope="col" className="px-5 py-2 text-right font-medium whitespace-nowrap">Oldest</th>
                <th scope="col" className="px-5 py-2 text-right font-medium whitespace-nowrap">Sent</th>
                <th scope="col" className="px-5 py-2 text-right font-medium whitespace-nowrap">Received</th>
                <th scope="col" className="px-5 py-2 text-right font-medium whitespace-nowrap">Deleted</th>
                {fifo && (
                  <>
                    <th scope="col" className="px-5 py-2 text-right font-medium whitespace-nowrap">Groups in flight</th>
                    <th scope="col" className="px-5 py-2 text-right font-medium whitespace-nowrap">Repeats</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {hours.map((hour) => (
                <tr key={hour.at}>
                  <td className="px-5 py-2 whitespace-nowrap">{formatWhen(hour.at)}</td>
                  <td className="px-5 py-2 text-right tabular-nums">{hour.waiting.toLocaleString('en-US')}</td>
                  <td className="px-5 py-2 text-right tabular-nums">{hour.inFlight.toLocaleString('en-US')}</td>
                  <td className="px-5 py-2 text-right whitespace-nowrap">{hour.oldestSeconds ? ageText(hour.oldestSeconds) : '–'}</td>
                  <td className="px-5 py-2 text-right tabular-nums">{hour.sent.toLocaleString('en-US')}</td>
                  <td className="px-5 py-2 text-right tabular-nums">{hour.received.toLocaleString('en-US')}</td>
                  <td className="px-5 py-2 text-right tabular-nums">{hour.deleted.toLocaleString('en-US')}</td>
                  {fifo && (
                    <>
                      <td className="px-5 py-2 text-right tabular-nums">{hour.groupsInFlight.toLocaleString('en-US')}</td>
                      <td className="px-5 py-2 text-right tabular-nums">{hour.repeated.toLocaleString('en-US')}</td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
};

/** A queue's alarms: each one's state and name, and where to set them. */
const QueueAlarms: React.FC<{ queueName: string; mayChange: boolean }> = ({ queueName, mayChange }) => {
  const [alarms, setAlarms] = useState<Alarm[] | null>(null);
  useEffect(() => {
    let current = true;
    alarmsApi
      .list()
      .then(({ data }) => current && setAlarms(data.filter((alarm) => alarm.queueName === queueName)))
      .catch(() => current && setAlarms(null));
    return () => {
      current = false;
    };
  }, [queueName]);
  if (alarms === null) return null;
  return (
    <Panel
      aria-label="Alarms"
      title="Alarms"
      description="On its messages waiting, their age and size, or its requests, as CloudWatch has SQS's; a dead-letter queue's waiting messages are the ones to watch."
      actions={
        mayChange && (
          <Link to={`/alarms?queue=${encodeURIComponent(queueName)}`} className="text-[13px]">
            Add one
          </Link>
        )
      }
    >
      {alarms.length === 0 ? (
        <p className="text-[13px] text-gray-600">None watches this queue.</p>
      ) : (
        <ul className="space-y-2.5">
          {alarms.map((alarm) => (
            <li key={alarm.id} data-alarm={alarm.id} className="flex items-center gap-2 text-[13px]">
              <StateBadge state={alarm.state} /> <span className="min-w-0 truncate text-gray-800">{alarm.name}</span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
};

/** An attribute as the page says it: seconds as a duration, bytes as a size. */
const valueText = (unit: string, value: number) => (unit === 'bytes' ? bytesText(value) : durationText(value));

const THROUGHPUT_KEPT = "SQS's FifoThroughputLimit: FF keeps it for the move to AWS, without effect here, where the plan's requests a second are the account's.";
const POLICY_KEPT = "SQS's access policy, in JSON: FF keeps it for the move to AWS and applies none, as an access key says what it reaches.";

/** A FIFO queue's three attributes, as its page says them. */
const FIFO_TEXT = {
  deduplicationScope: { queue: 'In the whole queue', messageGroup: 'In its group' },
  fifoThroughputLimit: { perQueue: 'The whole queue', perMessageGroupId: 'Each group' },
} as const;

/** An attribute as the page gives it: its name, and its value. */
const Attribute: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div className="grid gap-1 sm:grid-cols-[10rem_1fr]">
    <dt className="text-[13px] text-gray-600">{label}</dt>
    <dd className="m-0 text-[13px] text-ink">{children}</dd>
  </div>
);

/** The part of the attributes' form a FIFO queue has more: how a repeat is known, and where; and its throughput limit, kept for AWS. */
const FifoFields: React.FC<{ form: QueueForm; onChange(form: QueueForm): void }> = ({ form, onChange }) => (
  <>
    <label className="flex items-start gap-2 text-[13px] text-gray-700">
      <input type="checkbox" className="mt-0.5" checked={form.contentBasedDeduplication} onChange={(e) => onChange({ ...form, contentBasedDeduplication: e.target.checked })} />
      <span>Know a repeat by its body (ContentBasedDeduplication): without it, each message is sent with a deduplication ID of its own</span>
    </label>
    <label className="grid gap-1 text-[13px] text-gray-700 sm:grid-cols-[10rem_1fr] sm:items-center">
      <span>A repeat is known</span>
      <select
        className="select max-w-xs"
        value={form.deduplicationScope}
        onChange={(e) => onChange({ ...form, deduplicationScope: e.target.value as QueueForm['deduplicationScope'] })}
      >
        {Object.entries(FIFO_TEXT.deduplicationScope).map(([value, text]) => (
          <option key={value} value={value}>
            {text}
          </option>
        ))}
      </select>
    </label>
    <label className="grid gap-1 text-[13px] text-gray-700 sm:grid-cols-[10rem_1fr] sm:items-center">
      <span>Throughput limit</span>
      <select
        className="select max-w-xs"
        value={form.fifoThroughputLimit}
        aria-describedby="throughput-help"
        onChange={(e) => onChange({ ...form, fifoThroughputLimit: e.target.value as QueueForm['fifoThroughputLimit'] })}
      >
        {Object.entries(FIFO_TEXT.fifoThroughputLimit).map(([value, text]) => (
          <option key={value} value={value}>
            {text}
          </option>
        ))}
      </select>
      <span id="throughput-help" className="text-xs text-gray-500 sm:col-start-2">
        {THROUGHPUT_KEPT}
      </span>
    </label>
  </>
);

/** Its attributes: as they are, or the form that changes them. */
const Attributes: React.FC<{ queue: Queue; others: Queue[]; mayChange: boolean; onSaved(queue: Queue): void }> = ({ queue, others, mayChange, onSaved }) => {
  const [form, setForm] = useState<QueueForm | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const save = (event: React.FormEvent) => {
    event.preventDefault();
    if (!form) return;
    const built = queueAttributesBody(form, queue);
    if ('problem' in built) return setProblem(built.problem);
    setBusy(true);
    setProblem(null);
    void queuesApi
      .update(queue.name, built.body)
      .then(({ data }) => {
        onSaved(data);
        setForm(null);
      })
      .catch((failure: unknown) => setProblem(apiErrorMessage(failure)))
      .finally(() => setBusy(false));
  };

  return (
    <Panel
      title="Attributes"
      description="SQS's, with SQS's defaults until they are changed."
      actions={
        mayChange &&
        !form && (
          <button type="button" className="text-[13px] font-medium text-blue-700 hover:underline" onClick={() => setForm(queueForm(queue))}>
            Change
          </button>
        )
      }
    >
      {form ? (
        <form onSubmit={save} className="space-y-3" aria-label="The queue's attributes">
          {QUEUE_ATTRIBUTES.map(({ field, label, unit, help, min, max }) => (
            <label key={field} className="grid gap-1 text-[13px] text-gray-700 sm:grid-cols-[10rem_8rem_1fr] sm:items-center">
              <span>{label}</span>
              <input
                className="input font-mono"
                inputMode="numeric"
                value={form.values[field]}
                aria-describedby={`${field}-help`}
                onChange={(e) => setForm({ ...form, values: { ...form.values, [field]: e.target.value.trim() } })}
              />
              <span id={`${field}-help`} className="text-xs text-gray-500">
                {unit}, {min} to {max}: {help}
              </span>
            </label>
          ))}
          <label className="grid gap-1 text-[13px] text-gray-700 sm:grid-cols-[10rem_1fr] sm:items-center">
            <span>Dead-letter queue</span>
            <select className="select max-w-xs" value={form.deadLetterQueue} onChange={(e) => setForm({ ...form, deadLetterQueue: e.target.value })}>
              <option value="">None</option>
              {ofItsType(queue, others).map((other) => (
                <option key={other.name} value={other.name}>
                  {other.name}
                </option>
              ))}
            </select>
          </label>
          {form.deadLetterQueue && (
            <label className="grid gap-1 text-[13px] text-gray-700 sm:grid-cols-[10rem_8rem_1fr] sm:items-center">
              <span>Received at most</span>
              <input className="input font-mono" inputMode="numeric" value={form.maxReceiveCount} onChange={(e) => setForm({ ...form, maxReceiveCount: e.target.value.trim() })} />
              <span className="text-xs text-gray-500">times, 1 to 1,000: a message received more often goes to the dead-letter queue</span>
            </label>
          )}
          <label className="grid gap-1 text-[13px] text-gray-700 sm:grid-cols-[10rem_1fr] sm:items-center">
            <span>Takes dead letters of</span>
            <select className="select max-w-xs" value={form.usedBy} onChange={(e) => setForm({ ...form, usedBy: e.target.value as QueueForm['usedBy'] })}>
              <option value="allowAll">Any queue of the account</option>
              <option value="byQueue">Only the queues chosen</option>
              <option value="denyAll">No queue</option>
            </select>
          </label>
          {form.usedBy === 'byQueue' && (
            <fieldset className="grid gap-1 text-[13px] text-gray-700 sm:grid-cols-[10rem_1fr]">
              <legend className="sr-only">The queues that may use it as their dead-letter queue</legend>
              <div className="space-y-1 sm:col-start-2">
                {[...new Set([...ofItsType(queue, others).map((other) => other.name), ...form.usedByQueues])].map((name) => (
                  <label key={name} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={form.usedByQueues.includes(name)}
                      onChange={(e) => setForm({ ...form, usedByQueues: e.target.checked ? [...form.usedByQueues, name] : form.usedByQueues.filter((each) => each !== name) })}
                    />
                    <span className="break-all">{name}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          {queue.fifoQueue && <FifoFields form={form} onChange={setForm} />}
          <label className="grid gap-1 text-[13px] text-gray-700 sm:grid-cols-[10rem_1fr]">
            <span>Policy</span>
            <span className="grid gap-1">
              <textarea
                className="input min-h-24 w-full font-mono"
                spellCheck={false}
                value={form.policy}
                aria-describedby="policy-help"
                onChange={(e) => setForm({ ...form, policy: e.target.value })}
              />
              <span id="policy-help" className="text-xs text-gray-500">
                {POLICY_KEPT} Empty for none.
              </span>
            </span>
          </label>
          {problem && (
            <p role="alert" className="text-[13px] text-red-700">
              {problem}
            </p>
          )}
          <div className="flex gap-3">
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? 'Saving…' : 'Save'}
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => setForm(null)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <dl className="space-y-2.5">
          {QUEUE_ATTRIBUTES.map(({ field, label, unit }) => (
            <Attribute key={field} label={label}>
              {valueText(unit, queue[field])}
            </Attribute>
          ))}
          <Attribute label="Dead-letter queue">
            {queue.redrivePolicy
              ? `${nameOfQueueArn(queue.redrivePolicy.deadLetterTargetArn)}, after ${queue.redrivePolicy.maxReceiveCount} ${queue.redrivePolicy.maxReceiveCount === 1 ? 'receive' : 'receives'}${
                  others.some((other) => other.arn === queue.redrivePolicy?.deadLetterTargetArn) ? '' : ': gone since, so none moves, and its messages keep coming back'
                }`
              : 'None: a message comes back as often as it is received'}
          </Attribute>
          <Attribute label="Takes dead letters of">{usedByText(queue)}</Attribute>
          {queue.fifoQueue && (
            <>
              <Attribute label="A repeat is known">
                {queue.contentBasedDeduplication ? 'By its deduplication ID, or its body when sent without one' : 'By its deduplication ID, which each message is sent with'}; {FIFO_TEXT.deduplicationScope[queue.deduplicationScope ?? 'queue'].toLowerCase()}
              </Attribute>
              <Attribute label="Throughput limit">
                {FIFO_TEXT.fifoThroughputLimit[queue.fifoThroughputLimit ?? 'perQueue']}
                <p className="mt-1 text-xs text-gray-500">{THROUGHPUT_KEPT}</p>
              </Attribute>
            </>
          )}
          <Attribute label="Policy">
            {queue.policy ? (
              <>
                <pre className="m-0 max-h-64 overflow-auto font-mono text-xs">{policyText(queue)}</pre>
                <p className="mt-1 text-xs text-gray-500">{POLICY_KEPT}</p>
              </>
            ) : (
              'None'
            )}
          </Attribute>
        </dl>
      )}
    </Panel>
  );
};

/** Sending and receiving, to debug the queue, as SQS's operations do. */
const Messages: React.FC<{ queue: Queue; open: boolean; onChanged(): void }> = ({ queue, open, onChanged }) => {
  const [body, setBody] = useState('');
  const [group, setGroup] = useState('');
  const [deduplicationId, setDeduplicationId] = useState('');
  const needsId = queue.fifoQueue && !queue.contentBasedDeduplication;
  const [received, setReceived] = useState<ReceivedMessage[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const act = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await action();
      onChanged();
    } catch (failure) {
      setError(apiErrorMessage(failure));
    } finally {
      setBusy(false);
    }
  };
  const send = (event: React.FormEvent) => {
    event.preventDefault();
    void act(async () => {
      const { data } = await queuesApi.send(queue.name, {
        body,
        ...(group ? { messageGroupId: group } : {}),
        ...(queue.fifoQueue && deduplicationId ? { messageDeduplicationId: deduplicationId } : {}),
      });
      setBody('');
      setDeduplicationId('');
      setNote(`Sent: message ${data.messageId}${data.sequenceNumber ? `, number ${data.sequenceNumber}` : ''}.`);
    });
  };
  const receive = () =>
    act(async () => {
      const { data } = await queuesApi.receive(queue.name, { maxMessages: 10, waitTimeSeconds: 2 });
      setReceived(data);
      if (data.length === 0) setNote(`No message to receive: none is waiting, or those there are in flight${queue.fifoQueue ? ', in a group with one in flight,' : ''} or delayed.`);
    });
  const remove = (message: ReceivedMessage) =>
    act(async () => {
      await queuesApi.deleteMessage(queue.name, message.receiptHandle);
      setReceived((list) => (list ?? []).filter((each) => each.receiptHandle !== message.receiptHandle));
      setNote(`Deleted: message ${message.messageId}.`);
    });

  return (
    <Panel
      title="Messages"
      description={`To debug the queue. Receiving here is as any receive: each message received is hidden for ${durationText(queue.visibilityTimeout)}, and its receive counted, which a dead-letter queue counts too.`}
    >
      {open && (
        <form onSubmit={send} className="mb-4 space-y-2" aria-label="Send a message">
          <label htmlFor="message-body" className="block text-[13px] font-medium text-gray-700">
            A message&apos;s body
          </label>
          <textarea id="message-body" className="input min-h-20 w-full font-mono text-[13px]" value={body} onChange={(e) => setBody(e.target.value)} placeholder='{"order": 42}' />
          <label htmlFor="message-group" className="block text-[13px] font-medium text-gray-700">
            {queue.fifoQueue ? 'Its group' : 'Its group, if it has one'}
          </label>
          <input id="message-group" className="input w-full font-mono text-[13px] sm:max-w-xs" value={group} onChange={(e) => setGroup(e.target.value)} maxLength={128} placeholder="customer-42" aria-describedby="message-group-note" />
          <p id="message-group-note" className="text-xs text-gray-500">
            {queue.fifoQueue
              ? "SQS's MessageGroupId: the messages of a group are received in the order they were sent, and none while one before it is in flight."
              : "SQS's MessageGroupId: given back when the message is received. It doesn't change the order messages are received in."}
          </p>
          {queue.fifoQueue && (
            <>
              <label htmlFor="message-deduplication" className="block text-[13px] font-medium text-gray-700">
                {needsId ? 'Its deduplication ID' : 'Its deduplication ID, if not its body'}
              </label>
              <input
                id="message-deduplication"
                className="input w-full font-mono text-[13px] sm:max-w-xs"
                value={deduplicationId}
                onChange={(e) => setDeduplicationId(e.target.value)}
                maxLength={128}
                placeholder="order-42"
                aria-describedby="message-deduplication-note"
              />
              <p id="message-deduplication-note" className="text-xs text-gray-500">
                SQS&apos;s MessageDeduplicationId: a message sent again with it within five minutes isn&apos;t kept, and is answered as the first one.
              </p>
            </>
          )}
          <div className="flex flex-wrap gap-3">
            <button type="submit" className="btn btn-secondary" disabled={busy || body === '' || (queue.fifoQueue && group === '') || (needsId && deduplicationId === '')}>
              Send
            </button>
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void receive()}>
              Receive up to ten
            </button>
          </div>
        </form>
      )}
      {note && (
        <p role="status" className="mb-3 text-[13px] text-gray-700">
          {note}
        </p>
      )}
      {error && (
        <p role="alert" className="mb-3 text-[13px] text-red-700">
          {error}
        </p>
      )}
      {received && received.length > 0 && (
        <ul className="divide-y divide-gray-100" aria-label="Messages received">
          {received.map((message) => (
            <li key={message.receiptHandle} className="space-y-1.5 py-3">
              <pre className="overflow-x-auto rounded-md bg-gray-50 p-2.5 font-mono text-[13px] whitespace-pre-wrap break-all text-ink">{message.body}</pre>
              <p className="text-xs text-gray-500">
                Received {message.receiveCount === 1 ? 'once' : `${message.receiveCount} times`}, sent {formatWhen(message.sentAt)} by {message.senderId}
                {message.messageGroupId && `, group ${message.messageGroupId}`}
                {message.sequenceNumber && `, number ${message.sequenceNumber}`}
                {message.messageDeduplicationId && `, deduplication ID ${message.messageDeduplicationId}`}
                {message.sourceQueueArn && `, a dead letter of ${nameOfQueueArn(message.sourceQueueArn)}`}
                {Object.keys(message.attributes).length > 0 &&
                  `; ${Object.entries(message.attributes)
                    .map(([name, value]) => `${name} = ${value.stringValue ?? `(${value.dataType})`}`)
                    .join(', ')}`}
              </p>
              <button type="button" className="text-[13px] font-medium text-gray-600 hover:text-red-700" disabled={busy} onClick={() => void remove(message)} aria-label={`Delete message ${message.messageId}`}>
                Delete it
              </button>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
};

/** A queue's page: its addresses, its messages, its attributes, and, for those who may change it, its messages to debug it. */
const QueueDetail: React.FC = () => {
  const { name = '' } = useParams();
  const navigate = useNavigate();
  const { account } = useSession();
  const [queue, setQueue] = useState<Queue | null>(null);
  const [others, setOthers] = useState<Queue[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<'purge' | 'delete' | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [one, all] = await Promise.all([queuesApi.get(name), queuesApi.list()]);
      setQueue(one.data);
      setOthers(all.data.filter((each) => each.name !== name));
      setError(null);
    } catch (failure) {
      setError(apiErrorMessage(failure));
    }
  }, [name]);
  const refresh = useCallback(() => void load(), [load]);
  useEffect(refresh, [refresh]);

  if (!account) return null;
  if (error && !queue) {
    return (
      <Page>
        <p role="alert" className="text-red-700">
          {error}
        </p>
      </Page>
    );
  }
  if (!queue) return <Page>Loading…</Page>;

  const writer = can(account.role, 'change queues');
  const open = account.status === 'active' && !account.storageDisabledAt;
  const confirm = async () => {
    setBusy(true);
    try {
      if (confirming === 'delete') {
        await queuesApi.remove(queue.name);
        navigate('/queues');
        return;
      }
      await queuesApi.purge(queue.name);
      setConfirming(null);
      await load();
    } catch (failure) {
      setError(apiErrorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page>
      <PageHeader
        title={queue.name}
        crumbs={[{ label: 'Queues', to: '/queues' }]}
        aside={<StatusPill tone="ok" label="Available" title="AWS's SDKs and CLI send and receive its messages with the account's keys" />}
        description={
          queue.fifoQueue
            ? "A FIFO queue, as Amazon SQS's: the messages of a group are received in the order they were sent, and one sent again within five minutes is kept once."
            : "A standard queue, as Amazon SQS's: each message is received at least once, in about the order it was sent."
        }
        actions={
          writer &&
          !confirming && (
            <div className="flex gap-2">
              <button type="button" className="btn btn-secondary" onClick={refresh}>
                Refresh
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => setConfirming('purge')}>
                Purge
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => setConfirming('delete')}>
                Delete
              </button>
            </div>
          )
        }
      />
      {confirming && (
        <div role="alertdialog" aria-label={confirming === 'delete' ? `Delete ${queue.name}` : `Purge ${queue.name}`} className="card mb-6 space-y-3">
          <p className="text-gray-800">
            {confirming === 'delete'
              ? 'The queue is deleted, with every message in it, as SQS deletes one: nothing can bring them back. What sends to it is refused.'
              : 'Every message in it is deleted, as SQS purges a queue: nothing can bring them back. The queue stays.'}
          </p>
          <div className="flex gap-3">
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void confirm()}>
              {confirming === 'delete' ? 'Delete the queue' : 'Purge its messages'}
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => setConfirming(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="mb-4 text-red-700">
          {error}
        </p>
      )}
      {account.storageDisabledAt && (
        <Callout tone="danger" role="status" title="FF turned this account's queues off" className="mb-6">
          {account.storageDisabledReason} Its keys are refused until FF turns them on again. The messages are kept.
        </Callout>
      )}

      <KeyNumbers label="Its messages" className={`mb-6 grid-cols-2 ${queue.groups ? 'lg:grid-cols-5' : 'lg:grid-cols-4'}`}>
        <KeyNumber label="Waiting" value={queue.messages.available.toLocaleString('en-US')} note={<span>to be received now</span>} />
        <KeyNumber label="In flight" value={queue.messages.inFlight.toLocaleString('en-US')} note={<span>received, hidden for their visibility timeout</span>} />
        <KeyNumber label="Delayed" value={queue.messages.delayed.toLocaleString('en-US')} note={<span>waiting for their delay</span>} />
        {queue.groups && (
          <KeyNumber
            label="Groups"
            value={queue.groups.total.toLocaleString('en-US')}
            note={<span>{queue.groups.inFlight.toLocaleString('en-US')} with a message in flight, the rest of theirs waiting for it</span>}
          />
        )}
        <KeyNumber label="Holding" value={bytesText(queue.sizeBytes)} note={<span>as the plan counts its messages</span>} />
      </KeyNumbers>

      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        {/* A grid item grows to its content's width unless told not to: the commands and addresses wrap instead. */}
        <div className="min-w-0 space-y-6">
          <Panel title="Reach it" description="With one of the account's access keys; a function has a key of its own already.">
            <dl className="space-y-2.5">
              <Fact label="URL">{queue.url}</Fact>
              <Fact label="ARN">{queue.arn}</Fact>
              <Fact label="Endpoint">{endpointOf(queue)}</Fact>
            </dl>
            <div className="mt-4">
              <p className="mb-1.5 text-[13px] font-medium text-gray-700">The AWS CLI, with AWS_ENDPOINT_URL_SQS set to the endpoint</p>
              <Copyable value={cliCommands(queue)} label="the commands" />
            </div>
            <p className="mt-4 text-[13px] text-gray-600">
              In a function, <code className="font-mono">new SQSClient({'{}'})</code> and <code className="font-mono">boto3.client("sqs")</code> need no setting: its pods have its
              own key, the region and the endpoint, as on AWS Lambda with a role. There, find the queue by its name (GetQueueUrl); AWS&apos;s SDK for JavaScript sends a queue&apos;s
              requests to its URL&apos;s host.
            </p>
          </Panel>
          <QueueDeadLetters key={queue.name} queue={queue} others={others} mayMove={writer && open} onMoved={refresh} />
          {writer && <Messages queue={queue} open={open} onChanged={refresh} />}
        </div>
        <div className="min-w-0 space-y-6">
          <Attributes queue={queue} others={others} mayChange={writer} onSaved={setQueue} />
          <QueueReaders queue={queue} />
          <QueueAlarms queueName={queue.name} mayChange={writer && account.status === 'active'} />
          <p className="text-[13px] text-gray-500">Created {formatWhen(queue.createdAt)}; changed {formatWhen(queue.updatedAt)}.</p>
        </div>
      </div>
      {/* Seven columns, nine for a FIFO queue: the page's whole width, which the left column's isn't. */}
      <div className="mt-6">
        <QueueHours name={queue.name} fifo={queue.fifoQueue} />
      </div>
    </Page>
  );
};

export default QueueDetail;
