/**
 * The protocol a runtime image speaks, from its tag, as FF tags its runtimes: `ff-runtime-nodejs:24-v4`, and a
 * release's `ghcr.io/…/ff-runtime-nodejs:24-v4-ff-0.2.0`, by digest or not. Undefined for an image tagged otherwise,
 * or named by its digest alone: nothing then says its protocol.
 */
export function runtimeProtocolOf(image: string): number | undefined {
  const protocol = /:[^/:@]*?-v(\d+)(?:-[^/:@]*)?(?:@sha256:[0-9a-f]{64})?$/.exec(image)?.[1];
  return protocol === undefined ? undefined : Number(protocol);
}

/** The first protocol to hand a function AWS Lambda's event, rather than FF's original wrapper of it. */
export const LAMBDA_EVENT_PROTOCOL = 3;

/** The first protocol whose runtime says what its start took, in its first answer: its process's start, its boot and its load. */
export const START_TIMES_PROTOCOL = 4;
