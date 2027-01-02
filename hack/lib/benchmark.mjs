// What hack/queues-benchmark.mjs and hack/topics-benchmark.mjs share: a request that must succeed, a load of several
// connections for some seconds, and how its times are told.

const isThrottled = ({ __type = '' }) => /Throttl/.test(__type);

/**
 * `ask` of a client (aws-request.mjs), for what must succeed: a queue made, a subscription, a delete. Refused for
 * going too fast, as after a load that did, it is asked again for some seconds, so that nothing is left behind.
 */
export const must = (ask) => async (operation, input) => {
  for (let tries = 1; ; tries += 1) {
    const { status, document } = await ask(operation, input);
    if (status === 200) return document;
    if (!isThrottled(document) || tries === 40) throw new Error(`${operation}: ${status} ${document.__type ?? ''} ${document.message ?? ''}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
};

/** The time half of them took at most, and ninety-nine in a hundred, in milliseconds. */
export function spread(times) {
  const sorted = times.toSorted((a, b) => a - b);
  const at = (share) => Number((sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0).toFixed(1));
  return { p50_ms: at(0.5), p99_ms: at(0.99) };
}

/**
 * `turn(ask, n)` again and again on each of the connections, one request at a time on each, for so many seconds: how
 * many requests and messages a second, the time of a request, and what was refused, for going too fast apart. A turn
 * answers the messages it carried, which count when none of its requests was refused; `answered(operation, document)`
 * sees each answer.
 */
export async function load({ client, connections, seconds, turn, answered = () => {} }) {
  const times = [];
  const refusals = {};
  const refused = (why) => (refusals[why] = (refusals[why] ?? 0) + 1);
  let messages = 0;
  let throttled = 0;
  const ask = (turnOf) => async (operation, input) => {
    const from = performance.now();
    const { status, document } = await client(operation, input);
    if (status === 200) {
      times.push(performance.now() - from);
      answered(operation, document);
      return document;
    }
    turnOf.isRefused = true;
    if (isThrottled(document)) throttled += 1;
    else refused(`${status} ${document.__type ?? document.message}`);
    return document;
  };
  const started = performance.now();
  await Promise.all(Array.from({ length: connections }, async (_, n) => {
    while (performance.now() < started + seconds * 1000) {
      const turnOf = { isRefused: false };
      try {
        // Added once it is known: `messages += await …` would read the sum before the wait, and lose the others'.
        const carried = await turn(ask(turnOf), n);
        if (!turnOf.isRefused) messages += carried;
      } catch (error) {
        refused(error.code ?? error.message);
      }
    }
  }));
  const took = (performance.now() - started) / 1000;
  return { requests_per_second: Math.round(times.length / took), messages_per_second: Math.round(messages / took), ...spread(times), throttled, refusals };
}
