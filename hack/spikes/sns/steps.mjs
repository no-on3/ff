// A client's steps, one JSON line each on standard output: what it did, and what it was answered or how it failed.
export async function step(name, want, action) {
  const started = Date.now();
  let got = 'ok';
  let detail;
  let shown;
  try {
    detail = await action();
    shown = typeof detail === 'string' ? detail : JSON.stringify(detail);
  } catch (error) {
    got = error.name === 'Error' ? error.message : error.name;
    detail = error.message;
    shown = `${error.name}: ${error.message}`;
  }
  const ok = want === 'ok' ? got === 'ok' : got !== 'ok' && got.includes(want);
  console.log(JSON.stringify({ step: name, want, got, ok, ms: Date.now() - started, shown: shown?.slice(0, 400) }));
  if (!ok) process.exitCode = 1;
  return detail;
}
