/**
 * Lambda's FilterCriteria for a queue (ADR 0010): which of its messages the
 * function that reads it is called with, the others deleted without a call.
 * Each filter is one of EventBridge's patterns, held against the message's
 * record as the function would get it, its body read as JSON when it is some;
 * a message is given to the function when any of the filters takes it. The
 * cases are a table (filter-criteria-examples.json).
 */
import { EVENTBRIDGE_RULES, Filter, FilterPolicyError, FilterWork, bodyAsRead, filterOf, verdictOf } from '../common/filter-policy';
import { SqsRecord } from './sqs-event';

/** Lambda's most filters for a mapping, as an account has without asking for more, and its most characters in one. */
export const MAX_FILTERS = 5;
export const MAX_PATTERN_LENGTH = 4096;

/** What a pattern calls a message's body. */
const BODY = 'body';

const readPattern = (pattern: string): Filter | null => filterOf(pattern, 'MessageBody', EVENTBRIDGE_RULES);

/** Why Lambda refuses one of these patterns: its words, and after them what is wrong, which it doesn't say; undefined when it takes them all. */
export function patternsProblem(patterns: readonly string[]): string | undefined {
  try {
    patterns.forEach(readPattern);
  } catch (error) {
    if (error instanceof FilterPolicyError) return `Invalid filter pattern definition. ${error.reason}`;
    throw error;
  }
  return undefined;
}

/**
 * What a filter says of the body fits how the body is written, as Lambda's
 * guide has it: a pattern for the keys of a JSON body takes no other text, and
 * one for a plain text takes no JSON object or array.
 */
const forBody = (filter: Filter, isJson: boolean): Filter => filter.filter((keys) => keys.every(({ path }) => (isJson ? path !== BODY : !path.startsWith(`${BODY}.`))));

/**
 * Whether the function gets a message, by its record. One too long to go
 * through is given to it: what the filters say of it can't be told, and a
 * message is never deleted on a guess.
 */
export function messageFilter(patterns: readonly string[]): (record: SqsRecord) => boolean {
  const filters = patterns.map(readPattern);
  return (record) => {
    const parsed = bodyAsRead(record.body);
    const isJson = typeof parsed === 'object' && parsed !== null;
    const message = isJson ? { ...record, body: parsed } : record;
    const work = new FilterWork();
    return filters.length === 0 || filters.some((filter) => filter === null || verdictOf(forBody(filter, isJson), message, work) !== 'unwanted');
  };
}
