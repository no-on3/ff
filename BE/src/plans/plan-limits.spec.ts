import { DEFAULT_PLAN, PLATFORM_LIMITS, parsePlanLimits, planLimitsSchema } from './plan-limits';
import { DEFAULT_LIMITS } from './test-fixtures';

describe('parsePlanLimits (P-15, D5)', () => {
  const refusal = (limits: unknown) => {
    try {
      parsePlanLimits('pro', limits);
      return 'accepted';
    } catch (error) {
      return (error as Error).message;
    }
  };

  it("accepts the default plan's limits as they are", () => {
    expect(parsePlanLimits(DEFAULT_PLAN, DEFAULT_LIMITS)).toEqual(DEFAULT_LIMITS);
  });

  it('refuses a plan that lacks a limit, naming the plan and the limit: a request must not run without it', () => {
    const withoutOne: Record<string, unknown> = { ...DEFAULT_LIMITS };
    delete withoutOne.invokesPerSecond;

    expect(refusal(withoutOne)).toBe('The plan "pro" has invalid limits: invokesPerSecond: Invalid input: expected number, received undefined');
  });

  it("reads a plan with a limit it doesn't know, as a newer version's migrations leave one, and names it", () => {
    const unknown = jest.fn();

    expect(parsePlanLimits('pro', { ...DEFAULT_LIMITS, rockets: 3, trains: 1 }, unknown)).toEqual(DEFAULT_LIMITS);
    expect(parsePlanLimits('pro', DEFAULT_LIMITS, unknown)).toEqual(DEFAULT_LIMITS);
    expect(unknown.mock.calls).toEqual([[['rockets', 'trains']]]);
  });

  it("refuses an edit with a limit it doesn't know, so a misspelt one isn't silently ignored", () => {
    expect(planLimitsSchema.safeParse({ ...DEFAULT_LIMITS, memoryMB: 2048 }).error?.issues[0].message).toBe('Unrecognized key: "memoryMB"');
  });

  it("refuses more than the platform can run", () => {
    expect(refusal({ ...DEFAULT_LIMITS, memoryMb: PLATFORM_LIMITS.memoryMb + 1 })).toMatch(/memoryMb: Too big: expected number to be <=10240/);
    expect(refusal({ ...DEFAULT_LIMITS, timeoutSeconds: 901 })).toMatch(/timeoutSeconds: Too big/);
    expect(refusal({ ...DEFAULT_LIMITS, instancesPerFunction: 101 })).toMatch(/instancesPerFunction: Too big/);
  });

  it('refuses zero, fractions and a quota Kubernetes would refuse', () => {
    expect(refusal({ ...DEFAULT_LIMITS, functions: 0 })).toMatch(/functions: Too small/);
    expect(refusal({ ...DEFAULT_LIMITS, writesPerMinute: 1.5 })).toMatch(/writesPerMinute: Invalid input: expected int/);
    expect(refusal({ ...DEFAULT_LIMITS, quota: { ...DEFAULT_LIMITS.quota, memory: '8 GB' } })).toBe(
      'The plan "pro" has invalid limits: quota.memory: must be a Kubernetes quantity, such as 8, 500m or 8Gi',
    );
  });

  it('lets a plan have no queues and no mappings, but not a rate or a room of zero for messages', () => {
    expect(refusal({ ...DEFAULT_LIMITS, queues: 0, eventSourceMappingsPerFunction: 0 })).toBe('accepted');
    expect(refusal({ ...DEFAULT_LIMITS, queueRequestsPerSecond: 0 })).toMatch(/queueRequestsPerSecond: Too small/);
    expect(refusal({ ...DEFAULT_LIMITS, queueStorageMb: 0 })).toMatch(/queueStorageMb: Too small/);
  });

  it('refuses an empty plan, as the default plan was before it had limits', () => {
    expect(refusal({})).toMatch(/^The plan "pro" has invalid limits: functions: .*; memoryMb: /);
  });
});
