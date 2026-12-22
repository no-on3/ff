import { runtimeProtocolOf } from './runtime-protocol';

describe("a runtime image's protocol, from its tag", () => {
  it("reads the repository's tags, a release's, a registry with a port, and a digest after the tag", () => {
    const digest = `@sha256:${'a'.repeat(64)}`;
    expect(
      [
        'ff-runtime-nodejs:24-v4',
        'ff-runtime-python:3.13-v3',
        'ghcr.io/no-on3/ff-runtime-nodejs:24-v4-ff-0.2.0',
        `ghcr.io/no-on3/ff-runtime-python:3.13-v4-ff-0.2.0${digest}`,
        'registry.local:5000/ff/ff-runtime-python:3.13-v1',
        `ff-runtime-nodejs:24-v12${digest}`,
      ].map(runtimeProtocolOf),
    ).toEqual([4, 3, 4, 4, 1, 12]);
  });

  it("says none of an image named by its digest alone, of a tag without a protocol, or of a name without a tag", () => {
    expect([`ff-runtime-nodejs@sha256:${'a'.repeat(64)}`, 'ff-runtime-nodejs:latest', 'node:24', 'registry.local:5000/ff-runtime-nodejs', 'ff-runtime-v4'].map(runtimeProtocolOf)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});
