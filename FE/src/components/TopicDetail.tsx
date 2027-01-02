import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { formatWhen } from '../lib/accounts';
import { apiErrorMessage } from '../lib/functions';
import { bytesText } from '../lib/queues';
import { can } from '../lib/session';
import { type TopicForm, type TopicHour, LARGEST_MESSAGE, topicAttributesBody, topicCommands, topicForm, topicHours, topicTotals } from '../lib/topics';
import { Topic, topicsApi } from '../services/api';
import { useSession } from '../session/session';
import Copyable from './Copyable';
import { Attribute, Fact } from './Facts';
import { HoursTable } from './HoursTable';
import { KeyNumber, KeyNumbers } from './KeyNumbers';
import { Page, PageHeader } from './Page';
import { Callout, Panel } from './Panel';
import StatusPill from './StatusPill';
import { TopicPublish } from './TopicPublish';
import { TopicSubscriptions } from './TopicSubscriptions';
import { WatchedAlarms } from './WatchedAlarms';

/** The hours the page shows: half a day. */
const HOURS = 12;

const POLICY_KEPT = "SNS's access policy, in JSON: FF keeps it for the move to AWS and applies none, as an access key says what it reaches.";
const SCOPE_TEXT: Record<Topic['fifoThroughputScope'], string> = { Topic: 'In the whole topic', MessageGroup: 'In its group' };
const SIGNATURE_TEXT: Record<Topic['signatureVersion'], string> = { '1': '1: SHA1 with RSA', '2': '2: SHA256 with RSA' };

/** JSON as the page shows it. */
const Json: React.FC<{ value: Record<string, unknown> }> = ({ value }) => <pre className="m-0 max-h-64 overflow-auto font-mono text-xs">{JSON.stringify(value, null, 2)}</pre>;

/** The form of its attributes. */
const AttributesForm: React.FC<{ topic: Topic; onSaved(topic: Topic): void; onCancel(): void }> = ({ topic, onSaved, onCancel }) => {
  const [form, setForm] = useState<TopicForm>(topicForm(topic));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const set = (change: Partial<TopicForm>) => setForm({ ...form, ...change });

  const save = (event: React.FormEvent) => {
    event.preventDefault();
    const built = topicAttributesBody(form, topic);
    if ('problem' in built) return setProblem(built.problem);
    setBusy(true);
    setProblem(null);
    void topicsApi
      .update(topic.name, built.body)
      .then(({ data }) => onSaved(data))
      .catch((failure: unknown) => setProblem(apiErrorMessage(failure)))
      .finally(() => setBusy(false));
  };

  const field = 'grid gap-1 text-[13px] text-gray-700';
  return (
    <form onSubmit={save} className="space-y-3" aria-label="The topic's attributes">
      <label className={field}>
        Display name
        <input className="input" maxLength={100} value={form.displayName} onChange={(e) => set({ displayName: e.target.value })} />
      </label>
      {topic.fifoTopic && (
        <>
          <label className="flex items-start gap-2 text-[13px] text-gray-700">
            <input type="checkbox" className="mt-0.5" checked={form.contentBasedDeduplication} onChange={(e) => set({ contentBasedDeduplication: e.target.checked })} />
            <span>Know a repeat by its text (ContentBasedDeduplication): without it, each message is published with a deduplication ID of its own</span>
          </label>
          <label className={field}>
            A repeat is known
            <select className="select" value={form.fifoThroughputScope} onChange={(e) => set({ fifoThroughputScope: e.target.value as TopicForm['fifoThroughputScope'] })}>
              {Object.entries(SCOPE_TEXT).map(([value, text]) => (
                <option key={value} value={value}>
                  {text}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      {!topic.fifoTopic && (
        <label className={field}>
          Signature
          <select className="select" value={form.signatureVersion} onChange={(e) => set({ signatureVersion: e.target.value as TopicForm['signatureVersion'] })}>
            {Object.entries(SIGNATURE_TEXT).map(([value, text]) => (
              <option key={value} value={value}>
                {text}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className={field}>
        Largest message
        <input className="input font-mono" inputMode="numeric" value={form.maximumMessageSize} onChange={(e) => set({ maximumMessageSize: e.target.value.trim() })} />
        <span className="text-xs text-gray-500">
          bytes, {LARGEST_MESSAGE.min} to {LARGEST_MESSAGE.max}: a message and its attributes together
        </span>
      </label>
      {!topic.fifoTopic && (
        <label className={field}>
          Delivery policy
          <textarea className="input min-h-24 w-full font-mono" spellCheck={false} value={form.deliveryPolicy} onChange={(e) => set({ deliveryPolicy: e.target.value })} />
          <span className="text-xs text-gray-500">SNS&apos;s DeliveryPolicy, in JSON, for the HTTPS addresses. Empty for SNS&apos;s own way: three more tries, twenty seconds apart.</span>
        </label>
      )}
      <label className={field}>
        Policy
        <textarea className="input min-h-24 w-full font-mono" spellCheck={false} value={form.policy} onChange={(e) => set({ policy: e.target.value })} />
        <span className="text-xs text-gray-500">{POLICY_KEPT} Empty for the one SNS gives every topic.</span>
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
        <button type="button" className="btn btn-secondary" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
};

/** Its attributes: as they are, or the form that changes them. */
const Attributes: React.FC<{ topic: Topic; mayChange: boolean; onSaved(topic: Topic): void }> = ({ topic, mayChange, onSaved }) => {
  const [changing, setChanging] = useState(false);
  const saved = (changed: Topic) => {
    setChanging(false);
    onSaved(changed);
  };
  return (
    <Panel
      title="Attributes"
      description="SNS's, with SNS's defaults until they are changed."
      actions={
        mayChange &&
        !changing && (
          <button type="button" className="text-[13px] font-medium text-blue-700 hover:underline" onClick={() => setChanging(true)}>
            Change
          </button>
        )
      }
    >
      {changing ? (
        <AttributesForm topic={topic} onSaved={saved} onCancel={() => setChanging(false)} />
      ) : (
        <dl className="space-y-2.5">
          <Attribute label="Display name">{topic.displayName || 'None'}</Attribute>
          {topic.fifoTopic ? (
            <Attribute label="A repeat is known">
              {topic.contentBasedDeduplication ? 'By its deduplication ID, or its text when published without one' : 'By its deduplication ID, which each message is published with'};{' '}
              {SCOPE_TEXT[topic.fifoThroughputScope].toLowerCase()}
            </Attribute>
          ) : (
            <Attribute label="Signature">{SIGNATURE_TEXT[topic.signatureVersion]}</Attribute>
          )}
          <Attribute label="Largest message">{bytesText(topic.maximumMessageSize)}</Attribute>
          {!topic.fifoTopic && <Attribute label="Delivery policy">{topic.deliveryPolicy ? <Json value={topic.deliveryPolicy} /> : "SNS's own: three more tries, twenty seconds apart"}</Attribute>}
          <Attribute label="Policy">
            {topic.policy ? (
              <>
                <Json value={topic.policy} />
                <p className="mt-1 text-xs text-gray-500">{POLICY_KEPT}</p>
              </>
            ) : (
              'The one SNS gives every topic'
            )}
          </Attribute>
        </dl>
      )}
    </Panel>
  );
};

/** Its last hours, from its metrics: what was published, and what became of the copies. */
const LastHours: React.FC<{ hours: TopicHour[] | undefined }> = ({ hours }) => (
  <Panel
    title="The last hours"
    description="The messages published, and their copies, one for each subscription, as CloudWatch has SNS's metrics. Each minute is counted once it is over."
    flush
  >
    {hours === undefined ? (
      <p className="px-5 py-4 text-[13px] text-gray-500">Loading…</p>
    ) : hours.length === 0 ? (
      <p className="px-5 py-4 text-[13px] text-gray-600">Nothing in the last {HOURS} hours: no message published.</p>
    ) : (
      <HoursTable
        hours={hours}
        columns={[
          { label: 'Published', cell: (hour) => hour.published.toLocaleString('en-US') },
          { label: 'Delivered', cell: (hour) => hour.delivered.toLocaleString('en-US') },
          { label: 'Failed', cell: (hour) => hour.failed.toLocaleString('en-US') },
          { label: 'Left out by a filter', cell: (hour) => hour.filteredOut.toLocaleString('en-US') },
          { label: 'To a dead-letter queue', cell: (hour) => hour.redriven.toLocaleString('en-US') },
          { label: 'Mean size', cell: (hour) => (hour.averageBytes === null ? '–' : bytesText(Math.round(hour.averageBytes))) },
        ]}
      />
    )}
  </Panel>
);

/** A topic's page (ADR 0021): how to reach it, its subscriptions, its attributes, a message to try it, its last hours and its alarms. */
const TopicDetail: React.FC = () => {
  const { name = '' } = useParams();
  const navigate = useNavigate();
  const { account } = useSession();
  const [topic, setTopic] = useState<Topic | null>(null);
  /** undefined while loading; null when they can't be read, and the panel isn't shown. */
  const [hours, setHours] = useState<TopicHour[] | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setTopic((await topicsApi.get(name)).data);
      setError(null);
    } catch (failure) {
      setError(apiErrorMessage(failure));
    }
    const start = new Date(Date.now() - (HOURS - 1) * 3_600_000).toISOString();
    topicsApi.metrics(name, { period: 3600, start }).then(({ data }) => setHours(topicHours(data)), () => setHours(null));
  }, [name]);
  const refresh = useCallback(() => void load(), [load]);
  useEffect(refresh, [refresh]);

  if (!account) return null;
  if (error && !topic) {
    return (
      <Page>
        <PageHeader title="Topic" crumbs={[{ label: 'Topics', to: '/topics' }]} />
        <p role="alert" className="text-red-700">
          {error}
        </p>
      </Page>
    );
  }
  if (!topic) return <Page>Loading…</Page>;

  const writer = can(account.role, 'change topics');
  const open = account.status === 'active' && !account.storageDisabledAt;
  const totals = hours && topicTotals(hours);
  const figure = (value: number | undefined) => (value === undefined ? '–' : value.toLocaleString('en-US'));
  const remove = async () => {
    setBusy(true);
    try {
      await topicsApi.remove(topic.name);
      navigate('/topics');
    } catch (failure) {
      setError(apiErrorMessage(failure));
      setBusy(false);
    }
  };

  return (
    <Page>
      <PageHeader
        title={topic.name}
        crumbs={[{ label: 'Topics', to: '/topics' }]}
        aside={<StatusPill tone="ok" label="Available" title="AWS's SDKs and CLI publish to it with the account's keys" />}
        description={
          topic.fifoTopic
            ? "A FIFO topic, as Amazon SNS's: the messages of a group are in the order they were published in every queue subscribed, and one published again within five minutes goes nowhere."
            : "A standard topic, as Amazon SNS's: each message published to it goes at once to everything subscribed."
        }
        actions={
          !deleting && (
            <div className="flex gap-2">
              <button type="button" className="btn btn-secondary" onClick={refresh}>
                Refresh
              </button>
              {writer && (
                <button type="button" className="btn btn-secondary" onClick={() => setDeleting(true)}>
                  Delete
                </button>
              )}
            </div>
          )
        }
      />
      {deleting && (
        <div role="alertdialog" aria-label={`Delete ${topic.name}`} className="card mb-6 space-y-3">
          <p className="text-gray-800">
            The topic is deleted with its subscriptions, as SNS deletes one, and its alarms. What its queues have already stays there; what publishes to it is refused.
          </p>
          <div className="flex gap-3">
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void remove()}>
              Delete the topic
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => setDeleting(false)}>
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
        <Callout tone="danger" role="status" title="FF turned this account's topics off" className="mb-6">
          {account.storageDisabledReason} Its keys are refused, and no message is published, until FF turns them on again.
        </Callout>
      )}

      <KeyNumbers label="The topic in figures" className="mb-6 grid-cols-2 lg:grid-cols-4">
        <KeyNumber
          label="Subscriptions"
          value={figure(topic.subscriptions.confirmed)}
          note={<span>{topic.subscriptions.pending ? `and ${topic.subscriptions.pending} waiting for their address` : `of ${account.plan.limits.subscriptionsPerTopic} at most`}</span>}
        />
        <KeyNumber label="Published" value={figure(totals?.published)} note={<span>messages, in the last {HOURS} hours</span>} />
        <KeyNumber label="Delivered" value={figure(totals?.delivered)} note={<span>copies, one for each subscription</span>} />
        <KeyNumber label="Failed" value={figure(totals?.failed)} note={<span>copies, each failed try one</span>} />
      </KeyNumbers>

      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        {/* A grid item grows to its content's width unless told not to: the commands and addresses wrap instead. */}
        <div className="min-w-0 space-y-6">
          <TopicSubscriptions key={topic.name} topic={topic} account={account} mayChange={writer} open={open} onChanged={refresh} />
          {writer && open && <TopicPublish topic={topic} onPublished={refresh} />}
          <Panel title="Reach it" description="With one of the account's access keys; a function has a key of its own already.">
            <dl className="space-y-2.5">
              <Fact label="ARN">{topic.arn}</Fact>
              {account.aws.snsEndpoint && <Fact label="Endpoint">{account.aws.snsEndpoint}</Fact>}
            </dl>
            {account.aws.snsEndpoint ? (
              <div className="mt-4">
                <p className="mb-1.5 text-[13px] font-medium text-gray-700">The AWS CLI, at FF&apos;s SNS endpoint</p>
                <Copyable value={topicCommands(topic, account.aws)} label="the commands" />
              </div>
            ) : (
              <p className="mt-4 text-[13px] text-gray-600">This FF has no SNS endpoint: FF&apos;s API reaches the topic.</p>
            )}
            <p className="mt-4 text-[13px] text-gray-600">
              In a function, <code className="font-mono">new SNSClient({'{}'})</code> and <code className="font-mono">boto3.client("sns")</code> need no setting: its pods have its
              own key, the region and the endpoint, as on AWS Lambda with a role.
            </p>
          </Panel>
        </div>
        <div className="min-w-0 space-y-6">
          <Attributes topic={topic} mayChange={writer} onSaved={setTopic} />
          <WatchedAlarms
            kind="topic"
            named={topic.name}
            description="On its messages and what became of their copies, as CloudWatch has SNS's; those that failed are the ones to watch."
            mayChange={writer && account.status === 'active'}
          />
          <p className="text-[13px] text-gray-500">
            Created {formatWhen(topic.createdAt)}; changed {formatWhen(topic.updatedAt)}.
          </p>
        </div>
      </div>
      {/* Seven columns: the page's whole width, which the left column's isn't. */}
      {hours !== null && (
        <div className="mt-6">
          <LastHours hours={hours} />
        </div>
      )}
    </Page>
  );
};

export default TopicDetail;
