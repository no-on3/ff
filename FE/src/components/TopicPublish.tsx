import React, { useState } from 'react';
import { apiErrorMessage } from '../lib/functions';
import { NEW_MESSAGE, type PublishForm, publishBody } from '../lib/topics';
import { Topic, topicsApi } from '../services/api';
import { Panel } from './Panel';

/** A message published to try the topic, as SNS's Publish does. */
export const TopicPublish: React.FC<{ topic: Topic; onPublished(): void }> = ({ topic, onPublished }) => {
  const [form, setForm] = useState<PublishForm>(NEW_MESSAGE);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const set = (change: Partial<PublishForm>) => setForm({ ...form, ...change });

  const publish = (event: React.FormEvent) => {
    event.preventDefault();
    setNote(null);
    const built = publishBody(form, topic);
    if ('problem' in built) return setProblem(built.problem);
    setBusy(true);
    setProblem(null);
    void topicsApi
      .publish(topic.name, built.body)
      .then(({ data }) => {
        setForm({ ...form, message: '', deduplicationId: '' });
        setNote(`Published: message ${data.messageId}${data.sequenceNumber ? `, number ${data.sequenceNumber}` : ''}.`);
        onPublished();
      })
      .catch((failure: unknown) => setProblem(apiErrorMessage(failure)))
      .finally(() => setBusy(false));
  };

  return (
    <Panel title="Publish a message" description="To try the topic: everything subscribed to it gets the message, as from any other publisher, and it counts as a request.">
      <form onSubmit={publish} className="space-y-3" aria-label="Publish a message">
        <label className="block text-[13px] font-medium text-gray-700">
          The message
          <textarea className="input mt-1 min-h-20 w-full font-mono font-normal" value={form.message} onChange={(e) => set({ message: e.target.value })} placeholder='{"order": 42}' />
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-[13px] font-medium text-gray-700">
            Its subject, if it has one
            <input className="input mt-1 w-full font-normal" maxLength={100} value={form.subject} onChange={(e) => set({ subject: e.target.value })} />
          </label>
          <label className="block text-[13px] font-medium text-gray-700">
            {topic.fifoTopic ? 'Its group' : 'Its group, if it has one'}
            <input className="input mt-1 w-full font-mono font-normal" maxLength={128} placeholder="customer-42" value={form.group} onChange={(e) => set({ group: e.target.value })} />
          </label>
        </div>
        {topic.fifoTopic && (
          <label className="block text-[13px] font-medium text-gray-700">
            {topic.contentBasedDeduplication ? 'Its deduplication ID, if not its text' : 'Its deduplication ID'}
            <input className="input mt-1 w-full font-mono font-normal sm:max-w-xs" maxLength={128} placeholder="order-42" value={form.deduplicationId} onChange={(e) => set({ deduplicationId: e.target.value })} />
          </label>
        )}
        <label className="block text-[13px] font-medium text-gray-700">
          Its attributes, which a filter reads, if it has any
          <textarea
            className="input mt-1 min-h-14 w-full font-mono font-normal"
            spellCheck={false}
            value={form.attributes}
            onChange={(e) => set({ attributes: e.target.value })}
            placeholder='{"city": "Tunis", "price": 150}'
          />
          <span className="mt-1 block text-xs font-normal text-gray-500">A JSON object: a text is a String, a number a Number, an array a String.Array.</span>
        </label>
        <button type="submit" className="btn btn-secondary" disabled={busy || form.message === ''}>
          {busy ? 'Publishing…' : 'Publish'}
        </button>
      </form>
      {note && (
        <p role="status" className="mt-3 text-[13px] break-all text-gray-700">
          {note}
        </p>
      )}
      {problem && (
        <p role="alert" className="mt-3 text-[13px] text-red-700">
          {problem}
        </p>
      )}
    </Panel>
  );
};
