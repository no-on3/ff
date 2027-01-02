import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { formatWhen } from '../lib/accounts';
import { apiErrorMessage } from '../lib/functions';
import { moveBody, moveText, ofItsType } from '../lib/queues';
import { DeadLetterSource, Queue, QueueMove, queuesApi } from '../services/api';
import { Panel } from './Panel';

/** How often a move that runs is read again. */
const REFRESH_MS = 2000;

/** The ended moves the page shows. */
const SHOWN = 5;

/**
 * A dead-letter queue's part of its page: the queues whose failed messages
 * come to it, its messages sent back to them or to one queue, as SQS's message
 * move tasks, and how each move stands. Nothing for a queue no other uses and
 * that had no move.
 */
export const QueueDeadLetters: React.FC<{ queue: Queue; others: Queue[]; mayMove: boolean; onMoved(): void }> = ({ queue, others, mayMove, onMoved }) => {
  const [sources, setSources] = useState<DeadLetterSource[]>([]);
  const [moves, setMoves] = useState<QueueMove[]>([]);
  const [to, setTo] = useState('');
  const [rate, setRate] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = moves.find((move) => move.status === 'RUNNING');
  const ended = moves.filter((move) => move.status !== 'RUNNING').slice(0, SHOWN);

  const load = useCallback(async () => {
    try {
      const [from, made] = await Promise.all([queuesApi.sources(queue.name), queuesApi.moves(queue.name)]);
      setSources(from.data);
      setMoves(made.data);
    } catch (failure) {
      setError(apiErrorMessage(failure));
    }
  }, [queue.name]);
  useEffect(() => void load(), [load]);

  // While one runs, its count is read again; once it has ended, the queue's own counts are.
  const ran = useRef(false);
  useEffect(() => {
    if (!running && ran.current) onMoved();
    ran.current = Boolean(running);
    if (!running) return undefined;
    const timer = setTimeout(() => void load(), REFRESH_MS);
    return () => clearTimeout(timer);
  }, [running, load, onMoved]);

  if (sources.length === 0 && moves.length === 0) return null;

  const act = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await load();
    } catch (failure) {
      setError(apiErrorMessage(failure));
    } finally {
      setBusy(false);
    }
  };
  const start = (event: React.FormEvent) => {
    event.preventDefault();
    const built = moveBody(queue, to, rate);
    if ('problem' in built) return setError(built.problem);
    void act(() => queuesApi.startMove(queue.name, built.body));
  };

  return (
    <Panel title="Dead letters" description="A message received too often in one of these queues comes here. Once what failed is fixed, send them back: each arrives as a new message, and counts as one request.">
      <ul className="space-y-1.5 text-[13px]" aria-label="The queues whose dead letters come here">
        {sources.map((source) => (
          <li key={source.arn}>
            <Link to={`/queues/${source.name}`} className="font-semibold text-ink hover:underline">
              {source.name}
            </Link>
            <span className="text-gray-600">, after {source.maxReceiveCount === 1 ? '1 receive' : `${source.maxReceiveCount} receives`}</span>
          </li>
        ))}
      </ul>
      {sources.length === 0 && <p className="text-[13px] text-gray-600">No queue uses it as its dead-letter queue any more.</p>}
      {mayMove && sources.length > 0 && !running && (
        <form onSubmit={start} className="mt-4 flex flex-wrap items-end gap-3" aria-label="Send its messages back">
          <label className="grid gap-1 text-[13px] text-gray-700">
            <span>Send them to</span>
            <select className="select max-w-xs" value={to} onChange={(e) => setTo(e.target.value)}>
              <option value="">The queue each came from</option>
              {ofItsType(queue, others).map((other) => (
                <option key={other.name} value={other.name}>
                  {other.name}
                </option>
              ))}
            </select>
          </label>
          <label className="grid gap-1 text-[13px] text-gray-700">
            <span>Messages a second, at most</span>
            <input className="input w-40 font-mono" inputMode="numeric" value={rate} onChange={(e) => setRate(e.target.value.trim())} placeholder="no limit" />
          </label>
          <button type="submit" className="btn btn-secondary" disabled={busy}>
            Send back
          </button>
        </form>
      )}
      {running && (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <p role="status" className="text-[13px] text-gray-800">
            {moveText(running)}
          </p>
          {mayMove && (
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void act(() => queuesApi.cancelMove(queue.name, running.id))}>
              Stop
            </button>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="mt-3 text-[13px] text-red-700">
          {error}
        </p>
      )}
      {ended.length > 0 && (
        <ul className="mt-4 space-y-1.5 text-[13px] text-gray-600" aria-label="The last moves">
          {ended.map((move) => (
            <li key={move.id}>
              {formatWhen(move.startedAt)}: {moveText(move)}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
};
