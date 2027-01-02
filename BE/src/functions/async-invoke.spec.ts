import {
  AttemptOutcome,
  EventEnd,
  LAMBDA_RETRY_POLICY,
  afterAttempt,
  attemptsOf,
  deadLetterAttributes,
  invocationRecord,
  isRecorded,
  keptResponse,
  lastResponseOf,
  notificationAttributes,
  onClaim,
  qualifierOf,
  recordAttributes,
  scheduleAttributes,
  topicAttributes,
  triggerOf,
} from './async-invoke';

const SENT = new Date('2026-10-23T10:00:00Z');
const at = (seconds: number) => new Date(SENT.getTime() + seconds * 1000);
const none = { failures: 0, throttles: 0, settled: 0 };

describe('asynchronous calls, as AWS Lambda retries them (L1)', () => {
  describe('what an event keeps of its attempts', () => {
    it('starts with none, and reads only whole counts back', () => {
      expect(attemptsOf(null)).toEqual(none);
      expect(attemptsOf({ failures: 1, throttles: 3, settled: 4, other: 'kept elsewhere' })).toEqual({ failures: 1, throttles: 3, settled: 4 });
      expect(attemptsOf({ failures: '1', throttles: 1.5 })).toEqual(none);
    });

    it('keeps the version or the alias the call named, none for $LATEST', () => {
      expect([qualifierOf({ qualifier: 'live', failures: 1 }), qualifierOf({ qualifier: '3' }), qualifierOf({ qualifier: 3 }), qualifierOf(null)]).toEqual(['live', '3', undefined, undefined]);
    });

    it('keeps what brought the call beside it, which its attempts name: a schedule, a bucket, the call whose record it is', () => {
      const schedule = scheduleAttributes({ id: 'sched-1', name: 'nightly' });
      expect(schedule).toEqual({ origin: 'schedule', scheduleId: 'sched-1', scheduleName: 'nightly' });
      expect(triggerOf({ ...schedule, qualifier: 'live', failures: 1 })).toEqual({ schedule: 'nightly' });
      expect(triggerOf(notificationAttributes('photos'))).toEqual({ bucket: 'photos' });
      expect(triggerOf(topicAttributes('sales'))).toEqual({ topic: 'sales' });
      expect(triggerOf(recordAttributes('req-1'))).toEqual({ recordOf: 'req-1' });
    });

    it("says nothing of what brought a call of FF's API or Lambda's, nor of a run kept before runs named their schedule", () => {
      expect([triggerOf(null), triggerOf({ qualifier: 'live' }), triggerOf({ origin: 'schedule', scheduleId: 'sched-1' }), triggerOf({ origin: 'other', bucket: 'x' })]).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
    });
  });

  describe('after an attempt', () => {
    it('ends an event its function ran', () => {
      expect(afterAttempt(none, AttemptOutcome.SUCCESS, SENT, at(1), LAMBDA_RETRY_POLICY)).toEqual({ end: EventEnd.SUCCEEDED, attempts: { ...none, settled: 1 } });
    });

    it("retries a function's failure a minute later, then two minutes later, then drops the event: Lambda's two retries", () => {
      const first = afterAttempt(none, AttemptOutcome.FUNCTION_ERROR, SENT, at(1), LAMBDA_RETRY_POLICY);
      expect(first).toEqual({ retryAt: at(61), attempts: { failures: 1, throttles: 0, settled: 1 } });

      const second = afterAttempt((first as { attempts: typeof none }).attempts, AttemptOutcome.FUNCTION_ERROR, SENT, at(62), LAMBDA_RETRY_POLICY);
      expect(second).toEqual({ retryAt: at(182), attempts: { failures: 2, throttles: 0, settled: 2 } });

      const third = afterAttempt((second as { attempts: typeof none }).attempts, AttemptOutcome.FUNCTION_ERROR, SENT, at(183), LAMBDA_RETRY_POLICY);
      expect(third).toEqual({ end: EventEnd.RETRIES_EXHAUSTED, attempts: { failures: 3, throttles: 0, settled: 3 } });
    });

    it('retries a throttle, or a call FF could not make, after 1, 2, 4… seconds, up to five minutes, none of them counted as a retry', () => {
      let attempts = none;
      const waits: number[] = [];
      for (let n = 0; n < 11; n++) {
        const outcome = n % 2 ? AttemptOutcome.SYSTEM_ERROR : AttemptOutcome.THROTTLED;
        const next = afterAttempt(attempts, outcome, SENT, at(10), LAMBDA_RETRY_POLICY) as { retryAt: Date; attempts: typeof none };
        waits.push((next.retryAt.getTime() - at(10).getTime()) / 1000);
        attempts = next.attempts;
      }

      expect(waits).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300]);
      expect(attempts).toEqual({ failures: 0, throttles: 11, settled: 11 });
    });

    it('drops an event whose next attempt would come past its maximum age, six hours by default', () => {
      const late = at(6 * 3600 - 30);

      expect(afterAttempt(none, AttemptOutcome.FUNCTION_ERROR, SENT, late, LAMBDA_RETRY_POLICY)).toMatchObject({ end: EventEnd.TOO_OLD });
      expect(afterAttempt(none, AttemptOutcome.THROTTLED, SENT, late, LAMBDA_RETRY_POLICY)).toMatchObject({ retryAt: at(6 * 3600 - 29) });
    });

    it("follows the function's own policy: no retries, a shorter age", () => {
      const policy = { maximumRetryAttempts: 0, maximumEventAgeSeconds: 60 };

      expect(afterAttempt(none, AttemptOutcome.FUNCTION_ERROR, SENT, at(1), policy)).toMatchObject({ end: EventEnd.RETRIES_EXHAUSTED });
      expect(afterAttempt(none, AttemptOutcome.THROTTLED, SENT, at(59.5), policy)).toMatchObject({ end: EventEnd.TOO_OLD });
    });
  });

  describe("a call's record, as Lambda sends a destination one", () => {
    const call = { requestId: 'req-1', functionArn: 'arn:aws:lambda:tn-tunis-1:000000000001:function:orders', approximateInvokeCount: 3, requestPayload: { order: 42 }, timestamp: SENT };

    it("names the request, why it ends, the event and the last attempt's answer", () => {
      const response = { statusCode: 200, functionError: 'Unhandled' as const, payload: { errorType: 'Error', errorMessage: 'boom' } };

      expect(invocationRecord({ ...call, end: EventEnd.RETRIES_EXHAUSTED, response })).toEqual({
        version: '1.0',
        timestamp: '2026-10-23T10:00:00.000Z',
        requestContext: { requestId: 'req-1', functionArn: 'arn:aws:lambda:tn-tunis-1:000000000001:function:orders:$LATEST', condition: 'RetriesExhausted', approximateInvokeCount: 3 },
        requestPayload: { order: 42 },
        responseContext: { statusCode: 200, executedVersion: '$LATEST', functionError: 'Unhandled' },
        responsePayload: { errorType: 'Error', errorMessage: 'boom' },
      });
    });

    it("says Success and EventAgeExceeded as Lambda does, and leaves out the answer of an attempt that never ran", () => {
      expect(invocationRecord({ ...call, end: EventEnd.SUCCEEDED, response: { statusCode: 200, payload: 'done' } })).toMatchObject({
        requestContext: { condition: 'Success' },
        responseContext: { statusCode: 200, executedVersion: '$LATEST' },
        responsePayload: 'done',
      });
      const aged = invocationRecord({ ...call, end: EventEnd.TOO_OLD });
      expect([(aged.requestContext as { condition: string }).condition, 'responseContext' in aged, 'responsePayload' in aged]).toEqual(['EventAgeExceeded', false, false]);
    });

    it('names what the call named in its ARN, and the version that ran it, as Lambda does for a version or an alias', () => {
      const record = invocationRecord({ ...call, qualifier: 'live', end: EventEnd.SUCCEEDED, response: { statusCode: 200, executedVersion: '2', payload: 'done' } });

      expect([record.requestContext, record.responseContext]).toEqual([
        { requestId: 'req-1', functionArn: 'arn:aws:lambda:tn-tunis-1:000000000001:function:orders:live', condition: 'Success', approximateInvokeCount: 3 },
        { statusCode: 200, executedVersion: '2' },
      ]);
    });

    it('sends no record of an event whose function, version or alias is gone: no destination is told of it', () => {
      expect(Object.values(EventEnd).filter(isRecorded)).toEqual([EventEnd.SUCCEEDED, EventEnd.RETRIES_EXHAUSTED, EventEnd.TOO_OLD]);
    });

    it("keeps a failure's type and the start of its message with its event, and reads it back", () => {
      const kept = keptResponse({ statusCode: 200, functionError: 'Unhandled', executedVersion: '2', payload: { errorType: 'Error', errorMessage: 'y'.repeat(5000), stack: ['a'] } });

      expect(kept).toEqual({ statusCode: 200, functionError: 'Unhandled', executedVersion: '2', payload: { errorType: 'Error', errorMessage: 'y'.repeat(4096) } });
      expect([lastResponseOf({ lastResponse: kept }), lastResponseOf(null), lastResponseOf({ lastResponse: { statusCode: 'x' } })]).toEqual([kept, undefined, undefined]);
    });
  });

  describe("what Lambda puts beside an event in a dead-letter queue", () => {
    const requestId = { DataType: 'String', StringValue: 'req-1' };

    it("names the request, and the last attempt's status and the first kilobyte of its error, cut between characters", () => {
      const response = { statusCode: 200, functionError: 'Unhandled' as const, payload: { errorType: 'Error', errorMessage: `${'x'.repeat(1023)}é and more` } };

      expect(deadLetterAttributes('req-1', response)).toEqual({
        RequestID: requestId,
        ErrorCode: { DataType: 'Number', StringValue: '200' },
        ErrorMessage: { DataType: 'String', StringValue: 'x'.repeat(1023) },
      });
      expect(deadLetterAttributes('req-1', { statusCode: 429, payload: { errorType: 'TooManyRequestsException', errorMessage: 'Rate exceeded' } }).ErrorMessage.StringValue).toBe('Rate exceeded');
    });

    it("gives the error's type for an empty message, as SQS takes no empty value, and the request alone when no attempt answered", () => {
      expect(deadLetterAttributes('req-1', { statusCode: 200, payload: { errorType: 'TypeError', errorMessage: '' } }).ErrorMessage.StringValue).toBe('TypeError');
      expect(deadLetterAttributes('req-1', { statusCode: 500, payload: null }).ErrorMessage.StringValue).toBe('Error');
      expect(deadLetterAttributes('req-1', undefined)).toEqual({ RequestID: requestId });
    });
  });

  describe('a claim, before its attempt', () => {
    it('runs a new event, and one whose claims all kept their outcome', () => {
      expect(onClaim(none, 1, SENT, at(0), LAMBDA_RETRY_POLICY)).toEqual({ run: none });
      expect(onClaim({ failures: 1, throttles: 2, settled: 3 }, 4, SENT, at(300), LAMBDA_RETRY_POLICY)).toEqual({ run: { failures: 1, throttles: 2, settled: 3 } });
    });

    it('counts each claim that kept no outcome, lost with its backend, as a failed attempt', () => {
      expect(onClaim(none, 2, SENT, at(600), LAMBDA_RETRY_POLICY)).toEqual({ run: { failures: 1, throttles: 0, settled: 1 } });
      expect(onClaim({ failures: 1, throttles: 0, settled: 1 }, 3, SENT, at(900), LAMBDA_RETRY_POLICY)).toEqual({ run: { failures: 2, throttles: 0, settled: 2 } });
    });

    it('drops an event whose lost attempts used its retries, and one past its age', () => {
      expect(onClaim({ failures: 2, throttles: 0, settled: 2 }, 4, SENT, at(1200), LAMBDA_RETRY_POLICY)).toEqual({
        end: EventEnd.RETRIES_EXHAUSTED,
        attempts: { failures: 3, throttles: 0, settled: 3 },
      });
      expect(onClaim(none, 1, SENT, at(6 * 3600 + 1), LAMBDA_RETRY_POLICY)).toMatchObject({ end: EventEnd.TOO_OLD });
    });
  });
});
