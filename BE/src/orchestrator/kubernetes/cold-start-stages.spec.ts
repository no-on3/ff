import { P95_MIN_VALUES, STAGES, startMoments, stagesOf, summarize } from './cold-start-stages';

describe('cold start stages', () => {
  const seen = { arrived: 1_000, podAsked: 1_080, containerStarted: 2_000, listening: 2_450, loaded: 2_700, given: 2_760 };

  it("takes the container's start, its listening and its load from the runtime's own account of its start, to the millisecond", () => {
    const told = startMoments({ startedAt: 1_766_400_000_123, bootMs: 31.5, loadMs: 96.25 });
    expect(told).toEqual({ containerStarted: 1_766_400_000_123, listening: 1_766_400_000_154.5, loaded: 1_766_400_000_250.75 });
    const stages = stagesOf({ arrived: 1_766_400_000_000, podAsked: 1_766_400_000_020, ...told, given: 1_766_400_000_260.75 });
    expect([stages.asked, stages.placed, stages.booted, stages.loaded, stages.seen, stages.total]).toEqual([20, 103, 31.5, 96.25, 10, 260.75]);
  });

  it('times each stage from the moments at its two ends, and the whole wait', () => {
    expect(stagesOf(seen)).toEqual({ asked: 80, placed: 920, booted: 450, loaded: 250, seen: 60, total: 1_760 });
  });

  it('adds up to the whole wait when every moment was seen', () => {
    const stages = stagesOf(seen);
    expect(STAGES.reduce((sum, stage) => sum + (stages[stage] ?? 0), 0)).toBe(stages.total);
  });

  it("leaves the two stages beside a missing moment unknown, and doesn't share the time out between them", () => {
    expect(stagesOf({ ...seen, listening: undefined })).toEqual({ asked: 80, placed: 920, booted: undefined, loaded: undefined, seen: 60, total: 1_760 });
  });

  it('knows only the arrival when nothing else was seen, as for a pod that never started', () => {
    expect(stagesOf({ arrived: 1_000 })).toEqual({ asked: undefined, placed: undefined, booted: undefined, loaded: undefined, seen: undefined, total: undefined });
  });

  it('knows the first stages of a cold start that failed before the call was given', () => {
    expect(stagesOf({ ...seen, loaded: undefined, given: undefined })).toMatchObject({ asked: 80, placed: 920, booted: 450, loaded: undefined, seen: undefined, total: undefined });
  });

  it("leaves a stage unknown rather than negative when an end comes before its start, as a container's start in whole seconds can", () => {
    // The pod asked at 2.3 s, its container's start given as 2 s by Kubernetes: the clocks disagree, not the order.
    expect(stagesOf({ ...seen, podAsked: 2_300 })).toMatchObject({ asked: 1_300, placed: undefined, booted: 450 });
  });

  it('leaves a stage unknown when a moment is not a number, as a time that did not parse', () => {
    expect(stagesOf({ ...seen, containerStarted: Number.NaN })).toMatchObject({ placed: undefined, booted: undefined, asked: 80 });
  });

  it('takes a stage of no time at all', () => {
    expect(stagesOf({ ...seen, given: seen.loaded })).toMatchObject({ seen: 0 });
  });
});

describe('a summary of cold starts', () => {
  const times = (n: number) => Array.from({ length: n }, (_, i) => (i + 1) * 100);

  it('gives the count, the median and the slowest, and no 95th percentile under twenty values', () => {
    expect(summarize([500, 100, 300, 200, 400])).toEqual({ count: 5, median: 300, slowest: 500 });
    expect(summarize(times(P95_MIN_VALUES - 1))).not.toHaveProperty('p95');
  });

  it('takes the 95th percentile of twenty as the second slowest', () => {
    expect(summarize(times(20))).toEqual({ count: 20, median: 1_050, p95: 1_900, slowest: 2_000 });
  });

  it('takes the 95th percentile by its nearest rank past twenty', () => {
    expect(summarize(times(40)).p95).toBe(3_800);
    expect(summarize(times(21)).p95).toBe(2_000);
  });

  it("takes the mean of the two middle values as an even count's median", () => {
    expect(summarize([100, 400]).median).toBe(250);
  });

  it('leaves out the unknown, and counts what is left', () => {
    expect(summarize([undefined, 300, Number.NaN, 100])).toEqual({ count: 2, median: 200, slowest: 300 });
  });

  it('says only the count of nothing', () => {
    expect(summarize([])).toEqual({ count: 0 });
    expect(summarize([undefined])).toEqual({ count: 0 });
  });

  it("doesn't reorder the values it was given", () => {
    const values = [300, 100, 200];
    summarize(values);
    expect(values).toEqual([300, 100, 200]);
  });
});
