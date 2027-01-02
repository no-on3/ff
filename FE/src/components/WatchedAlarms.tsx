import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { type AlarmKind, alarmsOn } from '../lib/alarms';
import { Alarm, alarmsApi } from '../services/api';
import { StateBadge } from './Alarms';
import { Panel } from './Panel';

/**
 * The alarms on what a page shows, a function, a database, a bucket, a queue
 * or a topic: each one's state and name, and where to set them. Not shown
 * when they can't be read.
 */
export const WatchedAlarms: React.FC<{
  kind: AlarmKind;
  /** What the alarms name it by: a function's or a database's ID, any other's name. */
  named: string;
  /** What an alarm on it may watch. */
  description?: string;
  mayChange: boolean;
  className?: string;
  /** Under the list. */
  children?: React.ReactNode;
}> = ({ kind, named, description, mayChange, className, children }) => {
  const [alarms, setAlarms] = useState<Alarm[] | null>(null);
  useEffect(() => {
    let current = true;
    alarmsApi
      .list()
      .then(({ data }) => current && setAlarms(alarmsOn(data, kind, named)))
      .catch(() => current && setAlarms(null));
    return () => {
      current = false;
    };
  }, [kind, named]);
  if (alarms === null) return null;
  return (
    <Panel
      aria-label="Alarms"
      title="Alarms"
      className={className}
      description={description}
      actions={
        mayChange && (
          <Link to={`/alarms?${kind}=${encodeURIComponent(named)}`} className="text-[13px]">
            Add one
          </Link>
        )
      }
    >
      {alarms.length === 0 ? (
        <p className="text-[13px] text-gray-600">None watches this {kind}.</p>
      ) : (
        <ul className="space-y-2.5">
          {alarms.map((alarm) => (
            <li key={alarm.id} data-alarm={alarm.id} className="flex items-center gap-2 text-[13px]">
              <StateBadge state={alarm.state} /> <span className="min-w-0 truncate text-gray-800">{alarm.name}</span>
            </li>
          ))}
        </ul>
      )}
      {children}
    </Panel>
  );
};
