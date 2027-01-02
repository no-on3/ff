import React from 'react';
import { formatWhen } from '../lib/accounts';

/** What something was in its last hours: a row an hour, by when it began, and a column for each figure. */
export function HoursTable<Hour extends { at: string }>({ hours, columns }: { hours: Hour[]; columns: Array<{ label: string; cell(hour: Hour): React.ReactNode }> }): React.ReactElement {
  return (
    <div className="overflow-x-auto">
      {/* On a phone the table is wider than the panel: it scrolls, rather than lose its last columns. */}
      <table className="w-full text-left text-[13px]">
        <thead className="bg-gray-50/70 text-xs text-gray-500">
          <tr className="border-b border-line">
            <th scope="col" className="px-5 py-2 font-medium">Hour</th>
            {columns.map(({ label }) => (
              <th key={label} scope="col" className="px-5 py-2 text-right font-medium whitespace-nowrap">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {hours.map((hour) => (
            <tr key={hour.at}>
              <td className="px-5 py-2 whitespace-nowrap">{formatWhen(hour.at)}</td>
              {columns.map(({ label, cell }) => (
                <td key={label} className="px-5 py-2 text-right whitespace-nowrap tabular-nums">
                  {cell(hour)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
