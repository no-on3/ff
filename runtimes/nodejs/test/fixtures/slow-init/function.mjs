// Code that takes FF_TEST_INIT_MS to load (800 ms by default), an ES module's top-level await, and then fails to load
// when FF_TEST_INIT_FAILS is set: for the calls that arrive while it loads.
const loadedFor = Number(process.env.FF_TEST_INIT_MS ?? 800);
await new Promise((resolve) => setTimeout(resolve, loadedFor));
if (process.env.FF_TEST_INIT_FAILS) throw new Error('boom after loading a while');

export const handler = async (event) => ({ loadedFor, event });
