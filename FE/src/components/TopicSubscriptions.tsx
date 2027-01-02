import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { functionArn, nameOfArn } from '../lib/arns';
import { apiErrorMessage } from '../lib/functions';
import {
  NEW_SUBSCRIPTION,
  PROTOCOLS,
  type SubscriptionForm,
  deadLetterQueues,
  endpointText,
  functionOf,
  newSubscriptionBody,
  subscribable,
  subscriptionAttributes,
  subscriptionForm,
} from '../lib/topics';
import { Function, type MeAccount, Queue, Subscription, Topic, functionsApi, queuesApi, topicsApi } from '../services/api';
import { Panel } from './Panel';
import StatusPill from './StatusPill';

/** A field of the form: its name, its control, and a line under it. */
const Field: React.FC<{ label: string; help?: string; children: React.ReactNode }> = ({ label, help, children }) => (
  <label className="grid gap-1 text-[13px] text-gray-700 sm:grid-cols-[10rem_1fr]">
    <span className="sm:pt-2">{label}</span>
    <span className="grid gap-1">
      {children}
      {help && <span className="text-xs text-gray-500">{help}</span>}
    </span>
  </label>
);

/** The form that subscribes something, or changes how a subscription gets the messages: what gets them stays. */
const Editor: React.FC<{
  topic: Topic;
  /** The subscription it changes; none for a new one. */
  editing?: Subscription;
  account: MeAccount;
  queues: Queue[];
  functions: Function[];
  onDone(): void;
  onCancel(): void;
}> = ({ topic, editing, account, queues, functions, onDone, onCancel }) => {
  const before = editing ? subscriptionForm(editing) : NEW_SUBSCRIPTION;
  const [form, setForm] = useState<SubscriptionForm>(before);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const set = (change: Partial<SubscriptionForm>) => setForm({ ...form, ...change });

  const save = (event: React.FormEvent) => {
    event.preventDefault();
    let saving: Promise<unknown>;
    if (editing) {
      const built = subscriptionAttributes(form, before);
      if ('problem' in built) return setProblem(built.problem);
      saving = topicsApi.updateSubscription(editing.id, built.body);
    } else {
      const built = newSubscriptionBody(form);
      if ('problem' in built) return setProblem(built.problem);
      saving = topicsApi.subscribe(topic.name, built.body);
    }
    setBusy(true);
    setProblem(null);
    void saving
      .then(onDone)
      .catch((failure: unknown) => setProblem(apiErrorMessage(failure)))
      .finally(() => setBusy(false));
  };

  return (
    <form onSubmit={save} className="space-y-3 rounded-md border border-line bg-gray-50/60 p-4" aria-label={editing ? 'Change the subscription' : 'New subscription'}>
      {!editing && (
        <>
          <Field label="What gets the messages">
            <select className="select max-w-sm" value={form.protocol} onChange={(e) => set({ protocol: e.target.value as SubscriptionForm['protocol'], endpoint: '' })}>
              {PROTOCOLS.filter(({ fifo }) => fifo || !topic.fifoTopic).map(({ value, label }) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
          {form.protocol === 'https' ? (
            <Field label="Its address" help="FF posts to it once it has followed the link of the first message it gets, SNS's SubscriptionConfirmation, within two days.">
              <input className="input font-mono" type="url" placeholder="https://shop.example/orders" value={form.endpoint} onChange={(e) => set({ endpoint: e.target.value })} />
            </Field>
          ) : (
            <Field label={form.protocol === 'sqs' ? 'The queue' : 'The function'}>
              <select className="select max-w-sm" value={form.endpoint} onChange={(e) => set({ endpoint: e.target.value })}>
                <option value="">Choose one</option>
                {form.protocol === 'sqs'
                  ? subscribable(topic, queues).map((queue) => (
                      <option key={queue.arn} value={queue.arn}>
                        {queue.name}
                      </option>
                    ))
                  : functions.map((fn) => (
                      <option key={fn.id} value={functionArn(account, fn.name)}>
                        {fn.name}
                      </option>
                    ))}
              </select>
            </Field>
          )}
        </>
      )}
      {form.protocol !== 'lambda' && (
        <label className="flex items-start gap-2 text-[13px] text-gray-700">
          <input type="checkbox" className="mt-0.5" checked={form.rawMessageDelivery} onChange={(e) => set({ rawMessageDelivery: e.target.checked })} />
          <span>The message alone (RawMessageDelivery): without it, SNS&apos;s JSON around it, with its topic, its ID, its subject and its attributes</span>
        </label>
      )}
      <Field label="Filter" help="SNS's FilterPolicy, in JSON: it gets the messages that each key named takes, by one of its values. Empty for every message.">
        <textarea className="input min-h-20 w-full font-mono" spellCheck={false} placeholder='{"city": ["Tunis", "Sfax"]}' value={form.filterPolicy} onChange={(e) => set({ filterPolicy: e.target.value })} />
      </Field>
      {form.filterPolicy.trim() !== '' && (
        <Field label="The filter reads">
          <select className="select max-w-sm" value={form.filterPolicyScope} onChange={(e) => set({ filterPolicyScope: e.target.value as SubscriptionForm['filterPolicyScope'] })}>
            <option value="MessageAttributes">The message&apos;s attributes</option>
            <option value="MessageBody">The message itself, a JSON object</option>
          </select>
        </Field>
      )}
      <Field label="Dead-letter queue" help="Where a message goes that can't be delivered: its queue or its function gone, or its address failing every try.">
        <select className="select max-w-sm" value={form.deadLetterQueueArn} onChange={(e) => set({ deadLetterQueueArn: e.target.value })}>
          <option value="">None: such a message is lost</option>
          {[...new Set([...deadLetterQueues(topic, form.endpoint, queues).map((queue) => queue.arn), ...[form.deadLetterQueueArn].filter(Boolean)])].map((arn) => (
            <option key={arn} value={arn}>
              {nameOfArn(arn)}
            </option>
          ))}
        </select>
      </Field>
      {form.protocol === 'https' && (
        <Field label="Delivery policy" help="SNS's DeliveryPolicy, in JSON: how a message is sent again when the address fails it, and how many it gets a second. Empty for the topic's.">
          <textarea
            className="input min-h-20 w-full font-mono"
            spellCheck={false}
            placeholder='{"healthyRetryPolicy": {"numRetries": 5}}'
            value={form.deliveryPolicy}
            onChange={(e) => set({ deliveryPolicy: e.target.value })}
          />
        </Field>
      )}
      {problem && (
        <p role="alert" className="text-[13px] text-red-700">
          {problem}
        </p>
      )}
      <div className="flex gap-3">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Saving…' : editing ? 'Save' : 'Subscribe'}
        </button>
        <button type="button" className="btn btn-secondary" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
};

/** A subscription in the list: what gets the messages, whether it does yet, and how. */
const SubscriptionLine: React.FC<{ subscription: Subscription; functionId?: string }> = ({ subscription, functionId }) => {
  const { kind, name, to } = endpointText(subscription);
  const page = to ?? (functionId && `/functions/${functionId}`);
  const details = [
    subscription.rawMessageDelivery && 'the message alone',
    subscription.deadLetterQueueArn && `dead letters to ${nameOfArn(subscription.deadLetterQueueArn)}`,
    subscription.deliveryPolicy && 'a delivery policy of its own',
  ].filter(Boolean);
  return (
    <div className="min-w-0 flex-1 space-y-1">
      <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
        <span className="text-gray-600">{kind}</span>
        {page ? (
          <Link to={page} className="font-semibold break-all text-ink hover:underline">
            {name}
          </Link>
        ) : (
          <span className="font-semibold break-all text-ink">{name}</span>
        )}
        {subscription.status === 'confirmed' ? (
          <StatusPill tone="ok" label="Confirmed" />
        ) : (
          <StatusPill tone="warn" label="Waiting" title="Its address has two days to confirm it, by the link it was sent; it gets no message yet" />
        )}
      </p>
      <p className="m-0 text-xs text-gray-500">
        {subscription.filterPolicy ? (
          <>
            The messages whose {subscription.filterPolicyScope === 'MessageBody' ? 'text' : 'attributes'} its filter takes: <code className="font-mono break-all">{JSON.stringify(subscription.filterPolicy)}</code>
          </>
        ) : (
          'Every message'
        )}
        {details.length > 0 && `; ${details.join('; ')}`}
      </p>
    </div>
  );
};

/** A topic's subscriptions, each with its state, and for those who may, subscribing something, changing a subscription and ending one. */
export const TopicSubscriptions: React.FC<{ topic: Topic; account: MeAccount; mayChange: boolean; open: boolean; onChanged(): void }> = ({ topic, account, mayChange, open, onChanged }) => {
  const [subscriptions, setSubscriptions] = useState<Subscription[] | null>(null);
  const [queues, setQueues] = useState<Queue[]>([]);
  const [functions, setFunctions] = useState<Function[]>([]);
  /** The form open: a new subscription's, or a subscription's by its ID. */
  const [editing, setEditing] = useState<string | null>(null);
  const [ending, setEnding] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setSubscriptions((await topicsApi.subscriptions(topic.name)).data);
      setError(null);
    } catch (failure) {
      setError(apiErrorMessage(failure));
    }
  }, [topic.name]);
  useEffect(() => {
    void load();
    queuesApi.list().then(({ data }) => setQueues(data), () => setQueues([]));
    functionsApi.getAllFunctions().then(({ data }) => setFunctions(data), () => setFunctions([]));
  }, [load]);

  const changed = () => {
    setEditing(null);
    setEnding(null);
    void load();
    onChanged();
  };
  const end = (id: string) => void topicsApi.unsubscribe(id).then(changed, (failure: unknown) => setError(apiErrorMessage(failure)));
  const form = { topic, account, queues, functions, onDone: changed, onCancel: () => setEditing(null) };

  return (
    <Panel
      title="Subscriptions"
      aria-label="Subscriptions"
      description={topic.fifoTopic ? 'The queues that get each message, a FIFO queue in the order of its group.' : 'What gets each message published: queues and functions of the account, and HTTPS addresses.'}
      actions={
        mayChange &&
        open &&
        editing !== 'new' && (
          <button type="button" className="text-[13px] font-medium text-blue-700 hover:underline" onClick={() => setEditing('new')}>
            Subscribe
          </button>
        )
      }
    >
      <div className="space-y-4">
        {editing === 'new' && <Editor {...form} />}
        {error && (
          <p role="alert" className="text-[13px] text-red-700">
            {error}
          </p>
        )}
        {subscriptions === null && !error && <p className="text-[13px] text-gray-500">Loading…</p>}
        {subscriptions?.length === 0 && editing !== 'new' && <p className="text-[13px] text-gray-600">None: what is published goes nowhere.</p>}
        {subscriptions && subscriptions.length > 0 && (
          <ul className="divide-y divide-gray-100" aria-label="The topic's subscriptions">
            {subscriptions.map((subscription) => (
              <li key={subscription.id} data-subscription={subscription.id} className="space-y-3 py-3 first:pt-0 last:pb-0">
                <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                  <SubscriptionLine subscription={subscription} functionId={functions.find((fn) => fn.name === functionOf(subscription))?.id} />
                  {mayChange && editing !== subscription.id && ending !== subscription.id && (
                    <div className="flex gap-3 text-[13px] font-medium">
                      <button type="button" className="text-blue-700 hover:underline" aria-label={`Change the subscription of ${endpointText(subscription).name}`} onClick={() => setEditing(subscription.id)}>
                        Change
                      </button>
                      <button type="button" className="text-gray-600 hover:text-red-700" aria-label={`Unsubscribe ${endpointText(subscription).name}`} onClick={() => setEnding(subscription.id)}>
                        Unsubscribe
                      </button>
                    </div>
                  )}
                </div>
                {editing === subscription.id && <Editor {...form} editing={subscription} />}
                {ending === subscription.id && (
                  <div role="alertdialog" aria-label={`Unsubscribe ${endpointText(subscription).name}`} className="flex flex-wrap items-center gap-3 text-[13px] text-gray-800">
                    <span>It gets no message published from then on.</span>
                    <button type="button" className="btn btn-primary" onClick={() => end(subscription.id)}>
                      Unsubscribe
                    </button>
                    <button type="button" className="btn btn-secondary" onClick={() => setEnding(null)}>
                      Cancel
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Panel>
  );
};
