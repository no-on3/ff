import { greet } from './lib/greet';

// Whether this thread loaded the TypeScript compiler, for this file or the one it imports.
export async function handler(event: { name?: string }): Promise<{ message: string; typescriptLoaded: boolean }> {
  return { message: greet(event.name ?? 'world'), typescriptLoaded: Object.keys(require.cache).some((file) => file.includes('/node_modules/typescript/')) };
}
