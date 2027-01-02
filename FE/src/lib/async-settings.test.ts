import { describe, expect, it } from 'vitest';
import type { EventInvokeConfig, Metrics } from '../services/api';
import { asyncCallsText, asyncSettingsBody, asyncSettingsForm, asyncSettingsText, destinationName, destinationText, keptText } from './async-settings';

const ARN = 'arn:aws:lambda:tn-tunis-1:000000000001:function:failed-orders';
const QUEUE_ARN = 'arn:aws:sqs:tn-tunis-1:000000000001:failed-orders';
const TOPIC_ARN = 'arn:aws:sns:tn-tunis-1:000000000001:failures';
const config = (values: Partial<EventInvokeConfig> = {}): EventInvokeConfig => ({
  functionArn: 'arn:aws:lambda:tn-tunis-1:000000000001:function:orders:$LATEST',
  maximumRetryAttempts: null,
  maximumEventAgeInSeconds: null,
  destinationConfig: { onSuccess: {}, onFailure: {} },
  lastModified: '2026-10-23T10:00:00.000Z',
  ...values,
});

describe("a function's settings for its calls that don't wait", () => {
  it("say Lambda's defaults when there are none, and what is set when there are", () => {
    expect(asyncSettingsText(null)).toBe("AWS Lambda's defaults: a call that fails is retried twice, and kept 6 hours at most, going nowhere once it ends.");
    expect(asyncSettingsText(config({ maximumRetryAttempts: 0, maximumEventAgeInSeconds: 1800, destinationConfig: { onSuccess: {}, onFailure: { destination: ARN } } }))).toBe(
      'A call that fails is not retried, and kept 30 minutes at most; one that fails for good to failed-orders.',
    );
    expect(asyncSettingsText(config({ maximumRetryAttempts: 1, destinationConfig: { onSuccess: { destination: ARN }, onFailure: { destination: ARN } } }))).toBe(
      'A call that fails is retried once, and kept 6 hours at most; a call that succeeds goes on to failed-orders, one that fails for good to failed-orders.',
    );
  });

  it('fill the form, Lambda\'s defaults for what is not set, the destinations by name', () => {
    expect(asyncSettingsForm(null)).toEqual({ retries: 2, keptMinutes: '360', onSuccess: '', onFailure: '' });
    expect(asyncSettingsForm(config({ maximumRetryAttempts: 0, maximumEventAgeInSeconds: 120, destinationConfig: { onSuccess: { destination: ARN }, onFailure: {} } }))).toEqual({
      retries: 0,
      keptMinutes: '2',
      onSuccess: 'failed-orders',
      onFailure: '',
    });
  });

  it('send the form whole, its destinations by name, and none when there are none', () => {
    expect(asyncSettingsBody({ retries: 1, keptMinutes: '90', onSuccess: '', onFailure: 'failed-orders' })).toEqual({
      body: { maximumRetryAttempts: 1, maximumEventAgeInSeconds: 5400, destinationConfig: { onFailure: { destination: 'failed-orders' } } },
    });
    expect(asyncSettingsBody({ retries: 2, keptMinutes: '360', onSuccess: '', onFailure: '' })).toEqual({ body: { maximumRetryAttempts: 2, maximumEventAgeInSeconds: 21600 } });
  });

  it.each(['0', '361', '1.5', ''])('refuse to keep a call %j minutes, saying the bounds', (minutes) => {
    expect(asyncSettingsBody({ retries: 2, keptMinutes: minutes, onSuccess: '', onFailure: '' })).toEqual({
      problem: 'A call is kept from 1 minute to 360 minutes (6 hours), in whole minutes',
    });
  });

  it('say times and names as people read them', () => {
    expect([keptText(60), keptText(120), keptText(3600), keptText(21600), keptText(5400)]).toEqual(['1 minute', '2 minutes', '1 hour', '6 hours', '90 minutes']);
    expect([destinationName(ARN), destinationName(`${ARN}:$LATEST`), destinationName(`${ARN}:live`), destinationName(QUEUE_ARN), destinationName(undefined)]).toEqual([
      'failed-orders',
      'failed-orders',
      'failed-orders:live',
      QUEUE_ARN,
      '',
    ]);
    expect([destinationText(ARN), destinationText('failed-orders'), destinationText(`${ARN}:live`), destinationText(QUEUE_ARN), destinationText(TOPIC_ARN)]).toEqual([
      'failed-orders',
      'failed-orders',
      'failed-orders:live',
      'the queue failed-orders',
      'the topic failures',
    ]);
  });

  it('say a queue as a destination, and keep it in the form by its ARN, as the API gave it', () => {
    const queued = config({ destinationConfig: { onSuccess: {}, onFailure: { destination: QUEUE_ARN } } });
    expect(asyncSettingsText(queued)).toBe('A call that fails is retried twice, and kept 6 hours at most; one that fails for good to the queue failed-orders.');
    const form = asyncSettingsForm(queued);
    expect(form.onFailure).toBe(QUEUE_ARN);
    expect(asyncSettingsBody(form)).toEqual({ body: { maximumRetryAttempts: 2, maximumEventAgeInSeconds: 21600, destinationConfig: { onFailure: { destination: QUEUE_ARN } } } });
  });

  it('say a topic as a destination, and keep it in the form by its ARN too', () => {
    const told = config({ destinationConfig: { onSuccess: {}, onFailure: { destination: TOPIC_ARN } } });
    expect(asyncSettingsText(told)).toMatch(/; one that fails for good to the topic failures\.$/);
    expect(asyncSettingsBody(asyncSettingsForm(told))).toMatchObject({ body: { destinationConfig: { onFailure: { destination: TOPIC_ARN } } } });
  });

  it("keep an alias of a function in the form, and send it back so, which the API takes as its qualified ARN: a change of retries keeps it", () => {
    const aliased = config({ destinationConfig: { onSuccess: { destination: `${ARN}:live` }, onFailure: {} } });
    expect(asyncSettingsText(aliased)).toBe('A call that fails is retried twice, and kept 6 hours at most; a call that succeeds goes on to failed-orders:live.');
    const form = { ...asyncSettingsForm(aliased), retries: 0 };
    expect(asyncSettingsBody(form)).toEqual({ body: { maximumRetryAttempts: 0, maximumEventAgeInSeconds: 21600, destinationConfig: { onSuccess: { destination: 'failed-orders:live' } } } });
  });
});

describe("a function's calls that don't wait, in words", () => {
  const view = (received: number[], dropped: number[], failures: number[], ages: Array<number | null>) =>
    ({ metrics: { AsyncEventsReceived: received, AsyncEventsDropped: dropped, DestinationDeliveryFailures: failures, AsyncEventAge: { Average: ages, Maximum: ages } } }) as Pick<Metrics, 'metrics'>;

  it("says those kept, those dropped, the records not taken and the longest wait, as Lambda's metrics count them", () => {
    expect(asyncCallsText(view([4, 1], [0, 3], [0, 1], [120, 61_400]))).toBe("5 calls kept, 3 dropped, 1 record its destination didn't take; the longest wait for an attempt 61 s.");
    expect(asyncCallsText(view([1, 0], [0, 0], [0, 0], [450, null]))).toBe('1 call kept, 0 dropped; the longest wait for an attempt 450 ms.');
  });

  it('says nothing of a function without any', () => {
    expect(asyncCallsText(view([0, 0], [0, 0], [0, 0], [null, null]))).toBeNull();
  });
});
