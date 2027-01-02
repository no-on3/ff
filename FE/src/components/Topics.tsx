import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { formatWhen } from '../lib/accounts';
import { apiErrorMessage } from '../lib/functions';
import { nameToMake } from '../lib/queues';
import { can } from '../lib/session';
import { subscriptionsText, topicNameProblem } from '../lib/topics';
import { Topic, topicsApi } from '../services/api';
import { useSession } from '../session/session';
import { AccessKeysNote } from './AccessKeys';
import Icon from './Icon';
import { Page, PageHeader } from './Page';
import { Callout } from './Panel';

/**
 * The account's topics, as Amazon SNS's, standard and FIFO (ADR 0021): every
 * member sees them; owners and developers of an active account make them.
 */
const Topics: React.FC = () => {
  const { account } = useSession();
  const [topics, setTopics] = useState<Topic[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [fifo, setFifo] = useState(false);
  const [byContent, setByContent] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setTopics((await topicsApi.list()).data);
      setError(null);
    } catch (failure) {
      setError(apiErrorMessage(failure));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, account?.id]);

  if (!account) return null;
  const writer = can(account.role, 'change topics');
  const limit = account.plan.limits.topics;
  const open = account.status === 'active' && !account.storageDisabledAt && limit > 0;
  const made = nameToMake(name, fifo);
  const problem = naming ? topicNameProblem(made) : null;

  const create = (event: React.FormEvent) => {
    event.preventDefault();
    if (problem) return;
    setBusy(true);
    setError(null);
    void topicsApi
      .create(made, fifo && byContent ? { contentBasedDeduplication: true } : {})
      .then(async () => {
        setNaming(false);
        setName('');
        setFifo(false);
        setByContent(false);
        await load();
      })
      .catch((failure: unknown) => setError(apiErrorMessage(failure)))
      .finally(() => setBusy(false));
  };

  return (
    <Page>
      <PageHeader
        title="Topics"
        description="As Amazon SNS's: a message published to a topic goes at once to everything subscribed to it, queues, functions and HTTPS addresses. AWS's SDKs and CLI reach them at FF's SNS endpoint with one of the account's access keys, only the endpoint changed."
        actions={
          writer &&
          open &&
          !naming && (
            <button type="button" className="btn btn-primary" onClick={() => setNaming(true)}>
              <Icon name="plus" />
              Create topic
            </button>
          )
        }
      />
      {account.storageDisabledAt && (
        <Callout tone="danger" role="alert" title="FF turned this account's topics off" className="mb-6">
          {account.storageDisabledReason} Its keys are refused, and no message is published, until FF turns them on again.
        </Callout>
      )}
      {naming && (
        <form onSubmit={create} className="card mb-6 space-y-3" aria-label="New topic">
          <fieldset className="space-y-1.5 text-[13px] text-gray-700">
            <legend className="mb-1 text-sm font-medium">Type</legend>
            <label className="flex items-start gap-2">
              <input type="radio" name="topic-type" className="mt-0.5" checked={!fifo} onChange={() => setFifo(false)} />
              <span>Standard: each message goes to its queues, functions and addresses at least once, in about the order it was published</span>
            </label>
            <label className="flex items-start gap-2">
              <input type="radio" name="topic-type" className="mt-0.5" checked={fifo} onChange={() => setFifo(true)} />
              <span>FIFO: the messages of a group are in the order they were published in every queue, and one published again within five minutes goes nowhere. Queues alone subscribe to it</span>
            </label>
          </fieldset>
          <label htmlFor="topic-name" className="block text-sm font-medium text-gray-700">
            Name
          </label>
          <input id="topic-name" className="input max-w-sm font-mono" maxLength={256} value={name} onChange={(e) => setName(e.target.value.trim())} autoFocus />
          <p className={`text-xs ${problem && name !== '' ? 'text-amber-900' : 'text-gray-500'}`}>
            {problem && name !== ''
              ? problem
              : `Letters, digits, hyphens and underscores, the account's own: it ends the topic's ARN${fifo ? `, as ${made || 'orders.fifo'}: a FIFO topic's name ends with .fifo` : ''}.`}
          </p>
          {fifo && (
            <label className="flex items-start gap-2 text-[13px] text-gray-700">
              <input type="checkbox" className="mt-0.5" checked={byContent} onChange={(e) => setByContent(e.target.checked)} />
              <span>Know a repeat by its text (ContentBasedDeduplication): without it, each message is published with a deduplication ID of its own</span>
            </label>
          )}
          <div className="flex gap-3">
            <button type="submit" className="btn btn-primary" disabled={busy || !!problem}>
              {busy ? 'Creating…' : 'Create'}
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => setNaming(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {error && (
        <p role="alert" className="mb-4 text-red-700">
          {error}
        </p>
      )}
      <section className="mb-3 overflow-hidden rounded-lg border border-line bg-white shadow-sm" aria-label="The account's topics">
        {topics === null && !error ? (
          <p className="px-4 py-10 text-center text-gray-500">Loading…</p>
        ) : topics?.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <div className="mx-auto mb-3 grid size-10 place-items-center rounded-lg bg-blue-50 text-blue-600">
              <Icon name="topics" size={20} />
            </div>
            <h2 className="text-base font-semibold text-ink">No topics yet</h2>
            <p className="mx-auto mt-1 max-w-md text-gray-600">
              {limit === 0 ? (
                <>The {account.plan.name} plan has no topics.</>
              ) : (
                <>
                  {writer && open ? 'Create one here, or with the AWS CLI: ' : 'Owners and developers make them here, or with the AWS CLI: '}
                  <code className="font-mono text-[13px]">aws sns create-topic --name orders</code>.
                </>
              )}
            </p>
          </div>
        ) : (
          topics && (
            <div className="relative overflow-x-auto">
              <table className="w-full text-left">
                <thead className="bg-gray-50/70 text-xs text-gray-500">
                  <tr className="border-b border-line">
                    <th scope="col" className="px-3.5 py-2.5 font-medium">Name</th>
                    <th scope="col" className="px-3.5 py-2.5 font-medium">Sends to</th>
                    <th scope="col" className="hidden px-3.5 py-2.5 font-medium md:table-cell">Created</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {topics.map((topic) => (
                    <tr key={topic.name} className="hover:bg-gray-50/70">
                      <td className="px-3.5 py-3">
                        <Link to={`/topics/${topic.name}`} className="font-semibold break-all text-ink hover:underline">
                          {topic.name}
                        </Link>
                        {topic.fifoTopic && <span className="ml-2 rounded bg-blue-50 px-1.5 py-0.5 text-xs font-medium text-blue-700">FIFO</span>}
                        {topic.displayName && <span className="ml-2 text-xs text-gray-500">{topic.displayName}</span>}
                      </td>
                      <td className="px-3.5 py-3 text-gray-700">{subscriptionsText(topic.subscriptions)}</td>
                      <td className="hidden px-3.5 py-3 whitespace-nowrap text-gray-600 md:table-cell">{formatWhen(topic.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        )}
      </section>
      {topics && limit > 0 && (
        <p className="mb-8 text-[13px] text-gray-500">
          {topics.length} of the {account.plan.name} plan&apos;s {limit} {limit === 1 ? 'topic' : 'topics'}, each with {account.plan.limits.subscriptionsPerTopic} subscriptions at most.
        </p>
      )}
      <AccessKeysNote owner={can(account.role, 'manage the account')} what="them" />
    </Page>
  );
};

export default Topics;
