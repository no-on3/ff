import { functionResources } from './manifests';
import { covers, describeAmounts, sumOf } from '../quota-amounts';
import { amountOf, podCharge, shortOf } from './quota-room';

const MIB = 1024 ** 2;
const GVISOR = { memory: '40Mi', cpu: '25m' };

describe('quota room', () => {
  it('reads CPU in millicores, memory in bytes and counts as they are; none for a form Kubernetes would not write', () => {
    expect(amountOf('requests.cpu', '2.5')).toBe(2500);
    expect(amountOf('limits.cpu', '578m')).toBe(578);
    expect(amountOf('requests.memory', '8Gi')).toBe(8 * 1024 * MIB);
    expect(amountOf('limits.memory', '7809794048')).toBe(7809794048);
    expect(amountOf('pods', '7')).toBe(7);
    expect(amountOf('pods', 'seven')).toBeUndefined();
    expect(amountOf('pods', undefined)).toBeUndefined();
  });

  it("counts a function's pod as Kubernetes does: its container's requests and limits, each with its RuntimeClass's overhead", () => {
    expect(podCharge(functionResources(1024, 0), GVISOR)).toEqual({
      pods: 1,
      'requests.cpu': 579 + 25,
      'limits.cpu': 579 + 25,
      'requests.memory': 1064 * MIB,
      'limits.memory': 1064 * MIB,
    });
    // A pod that starts with a whole CPU: its limit is that while it starts, its request its size's less a millicore.
    expect(podCharge(functionResources(128, 1000))).toMatchObject({ 'requests.cpu': 99, 'limits.cpu': 1000, 'requests.memory': 128 * MIB });
  });

  it("finds what the quota's status lacks for a pod, beside what is reserved already", () => {
    const status = { hard: { pods: '20', 'requests.memory': '8Gi', 'limits.memory': '8Gi' }, used: { pods: '7', 'requests.memory': '7448Mi', 'limits.memory': '7448Mi' } };
    const need = podCharge(functionResources(1024, 0), GVISOR);

    expect(shortOf(status, need)).toEqual({ 'requests.memory': 320 * MIB, 'limits.memory': 320 * MIB });
    expect(shortOf(status, podCharge(functionResources(512, 0), GVISOR))).toBeUndefined();
    // A cold start that found room a moment ago, and whose pod Kubernetes doesn't count yet, holds that room.
    expect(shortOf(status, podCharge(functionResources(256, 0), GVISOR), podCharge(functionResources(512, 0), GVISOR))).toEqual({
      'requests.memory': (296 + 552 - 744) * MIB,
      'limits.memory': (296 + 552 - 744) * MIB,
    });
  });

  it('counts room on its way as there: pods told to stop, which the quota counts until they have gone', () => {
    // Seven 1,064 MiB pods, 744 MiB free.
    const status = { hard: { pods: '20', 'requests.memory': '8Gi', 'limits.memory': '8Gi' }, used: { pods: '7', 'requests.memory': '7448Mi', 'limits.memory': '7448Mi' } };
    const one = podCharge(functionResources(1024, 0), GVISOR);
    const short = { 'requests.memory': 320 * MIB, 'limits.memory': 320 * MIB };

    expect(shortOf(status, one)).toEqual(short);
    // One of them told to stop: room for one more once it has gone, and for none beside the room a cold start holds.
    expect(shortOf(status, one, {}, one)).toBeUndefined();
    expect(shortOf(status, one, one, one)).toEqual(short);
    expect(shortOf(status, one, one, sumOf([one, one]))).toBeUndefined();
  });

  it("lacks nothing in a resource the quota doesn't limit, or whose use it doesn't say in a form it reads", () => {
    const need = podCharge(functionResources(1024, 0), GVISOR);

    expect(shortOf(undefined, need)).toBeUndefined();
    expect(shortOf({ hard: { pods: '1' } }, need)).toBeUndefined();
    expect(shortOf({ hard: { pods: '1' }, used: { pods: '1' } }, need)).toEqual({ pods: 1 });
    expect(shortOf({ hard: { 'requests.memory': '1Gi' }, used: { 'requests.memory': 'a lot' } }, need)).toBeUndefined();
  });

  it('adds amounts up, and says whether they give what is short', () => {
    const one = podCharge(functionResources(1024, 0), GVISOR);
    const two = sumOf([one, one]);

    expect(two).toMatchObject({ pods: 2, 'requests.memory': 2 * 1064 * MIB });
    expect(covers(two, { 'requests.memory': 2000 * MIB, pods: 2 })).toBe(true);
    expect(covers(one, { 'requests.memory': 2000 * MIB })).toBe(false);
    expect(covers({}, {})).toBe(true);
  });

  it('says amounts in the units Kubernetes writes them in', () => {
    expect(describeAmounts({ 'requests.memory': 320 * MIB + 1, 'requests.cpu': 604, pods: 1 })).toBe('requests.memory 321Mi, requests.cpu 604m, pods 1');
  });
});
