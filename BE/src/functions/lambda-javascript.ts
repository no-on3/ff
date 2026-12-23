import { BadRequestException } from '@nestjs/common';
import { transpileAsRuntime, TypeScriptSyntaxError } from '../packages/runtime-transpile';

/**
 * Inline TypeScript as JavaScript that AWS Lambda's Node.js runtime loads from `function.js`: transpiled as FF's
 * Node.js runtime transpiles it before running it (packages/runtime-transpile.ts), so that it runs on Lambda as it
 * ran on FF; without the runtime's inline source map, which Lambda doesn't need. Code with a syntax error, which never
 * loaded on FF either, is refused, its first errors named.
 */
export async function lambdaJavaScript(code: string): Promise<string> {
  try {
    return await transpileAsRuntime(code, { fileName: 'function.ts', sourceMap: false });
  } catch (error) {
    if (error instanceof TypeScriptSyntaxError) throw new BadRequestException(`The function's code doesn't transpile to JavaScript: ${error.errors}`);
    throw error;
  }
}
