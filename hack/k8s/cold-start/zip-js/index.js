// The cold start benchmark's JavaScript, packaged as a zip: no TypeScript to transpile, no library to load.
exports.handler = async (event) => ({ message: `Hello ${event.name ?? 'world'}` });
