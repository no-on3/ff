// A client's steps, one JSON line each on standard output: what it did, and what it was answered or how it failed.
export async function step(name, want, action) {
  const started = Date.now();
  let got = 'ok';
  let detail;
  try {
    detail = await action();
  } catch (error) {
    got = error.name === 'Error' ? error.message : error.name;
    detail = error.message;
  }
  const asWanted = want === 'ok' ? got === 'ok' : got !== 'ok' && got.includes(want);
  console.log(JSON.stringify({ step: name, want, got, as_wanted: asWanted, ms: Date.now() - started, ...(detail === undefined ? {} : { detail: String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 400) }) }));
  if (!asWanted) process.exitCode = 1;
  return detail;
}
