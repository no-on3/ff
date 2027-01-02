import { BadRequestException, Body, Controller, Delete, Get, Headers, Param, ParseUUIDPipe, Patch, Post, Put, Query, Res, StreamableFile } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiProduces, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import type { ServerResponse } from 'node:http';
import { Principal } from '../auth/principal';
import { RequireActiveAccount, RequireRole, RequireScope, WRITERS } from '../auth/route-rules';
import { booleanQuery } from '../common/boolean-query';
import { Invocation } from '../plans/rate-limits';
import { StacksService } from '../stacks/stacks.service';
import { KeyUses } from '../storage/key-uses.service';
import { ResourceTagsService, taggedFunction } from '../tags/resource-tags.service';
import { CreateFunctionDto } from './dto/create-function.dto';
import { FunctionLogsQuery, FunctionLogsStreamQuery, FunctionLogsView } from './dto/function-logs.dto';
import { FunctionKeyUsesView } from './dto/key-uses.dto';
import { AsyncInvocationView, InvocationType, InvokeFunctionDto } from './dto/invoke-function.dto';
import { ListFunctionsQuery } from './dto/list-functions.dto';
import { ListInvocationsQuery } from './dto/list-invocations.dto';
import { SecretsView, UpdateSecretsDto } from './dto/secrets.dto';
import { UpdateFunctionDto } from './dto/update-function.dto';
import { ScalingConfig, UpdateScalingConfigDto } from './dto/update-scaling-config.dto';
import { FunctionInvocation } from './entities/function-invocation.entity';
import { Function } from './entities/function.entity';
import { sendEvents } from './event-stream';
import { AsyncInvocationsService } from './async-invocations.service';
import { EventInvokeConfigService } from './event-invoke-config.service';
import { FunctionView, FunctionsService, LambdaFields, StartedChange } from './functions.service';
import { TRACE_HEADER, rootHeader, traceOf } from './trace';

const INVOCATION_TYPES = Object.values(InvocationType) as string[];

/** What FF's answers for a function add: the stack it is in (ADR 0016), null for none. */
interface InStack {
  stack: string | null;
}

/** A function's own answer adds its tags, as Lambda's GetFunction does; a list leaves them out, as ListFunctions does. */
interface WithTags {
  tags: Record<string, string>;
}

type FunctionAnswer = FunctionView & InStack & WithTags;

/** The call's invocation type: the header's, as Lambda takes it, else the body's, else RequestResponse. */
export function invocationTypeOf(header: string | undefined, body: InvocationType | undefined): InvocationType {
  if (header === undefined) return body ?? InvocationType.REQUEST_RESPONSE;
  if (!INVOCATION_TYPES.includes(header)) throw new BadRequestException(`X-Amz-Invocation-Type must be ${INVOCATION_TYPES.join(', ')}: "${header}" is none of them`);
  return header as InvocationType;
}

/** The name of the function's zip, which any header holds: its own, a character Lambda's rule for names refuses made `_`. */
export const codeFileName = (name: string): string => `${name.replace(/[^A-Za-z0-9_-]/g, '_')}.zip`;

/**
 * Every route acts for the caller's account (D4): without a principal it
 * answers 401, and another account's function answers 404, exactly like one
 * that doesn't exist. The service scopes every query to the account. Viewers
 * only read; deploying and invoking need an active account (P-12).
 */
@ApiTags('functions')
@Controller('functions')
export class FunctionsController {
  constructor(
    private readonly functionsService: FunctionsService,
    private readonly asyncInvocations: AsyncInvocationsService,
    private readonly keyUses: KeyUses,
    private readonly stacks: StacksService,
    private readonly configs: EventInvokeConfigService,
    private readonly tags: ResourceTagsService,
  ) {}

  /** The functions, each with the stack it is in, null for none, as `ff deploy` made it from a template. */
  private async withStacks<T extends Function>(accountId: string, functions: T[]): Promise<(T & InStack)[]> {
    const stackOf = await this.stacks.ofFunctions(accountId, functions.map((function_) => function_.name));
    return functions.map((function_) => ({ ...function_, stack: stackOf.get(function_.name) ?? null }));
  }

  private async answer(accountId: string, function_: FunctionView): Promise<FunctionAnswer> {
    const [inStack] = await this.withStacks(accountId, [function_]);
    return { ...inStack, tags: await this.tags.of(taggedFunction(function_.id)) };
  }

  /** The fields of Lambda's that FF's API takes too, its dead-letter queue or topic the account's. */
  private async lambdaFields(accountId: string, { description, deadLetterTargetArn }: LambdaFields): Promise<LambdaFields> {
    if (deadLetterTargetArn) await this.configs.checkedTarget(accountId, 'deadLetterTargetArn', deadLetterTargetArn);
    return { description, deadLetterTargetArn };
  }

  /**
   * The change rolled out, then the tags sent replacing the function's: a
   * failed change leaves them as they were, as it leaves the rest.
   */
  private async live(accountId: string, started: StartedChange, tags: Record<string, string> | undefined): Promise<FunctionAnswer> {
    const function_ = await started.rollOut();
    if (tags) await this.tags.replace(accountId, taggedFunction(function_.id), tags);
    return this.answer(accountId, function_);
  }

  @Post()
  @RequireScope('functions:write')
  @RequireRole(...WRITERS)
  @RequireActiveAccount()
  @ApiOperation({
    summary: 'Create a new function',
    description:
      'Answers once an instance runs the code. When it can\'t, the function is saved all the same, as ERROR with the reason, ' +
      "and the error's body names it in `functionId`: fix it with PUT /functions/{id}, or delete it, rather than create it again. " +
      'Code that fails to load is reported as soon as its runtime says so, in a few seconds.',
  })
  @ApiResponse({ status: 201, description: 'Function created successfully', type: Function })
  @ApiResponse({
    status: 400,
    description:
      'The request was refused (validation, the plan), and nothing was saved; or the code failed to load, and `functionId` names the function saved as ERROR',
  })
  @ApiResponse({ status: 409, description: 'Another of the account\'s functions has the name: names are unique within an account. Nothing was saved' })
  async create(@Body() createFunctionDto: CreateFunctionDto, @Principal() principal: Principal): Promise<FunctionAnswer> {
    const { description, deadLetterTargetArn, tags, ...fields } = createFunctionDto;
    const lambda = await this.lambdaFields(principal.accountId, { description, deadLetterTargetArn });
    return this.live(principal.accountId, await this.functionsService.startCreate(principal.accountId, fields, lambda), tags);
  }

  @Get()
  @RequireScope('functions:read')
  @ApiOperation({ summary: "List the account's functions, newest first, each with the stack it is in; with name, the one of that name" })
  @ApiResponse({ status: 200, description: 'List of functions', type: [Function] })
  async findAll(@Query() query: ListFunctionsQuery, @Principal() principal: Principal): Promise<(Function & InStack)[]> {
    return this.withStacks(principal.accountId, await this.functionsService.findAll(principal.accountId, query.name));
  }

  @Get(':id')
  @RequireScope('functions:read')
  @ApiOperation({ summary: 'Get a function by ID' })
  @ApiResponse({
    status: 200,
    description: "Function details, with its environment variables, never its secrets' values, its tags, and the stack it is in, null for none",
    type: Function,
  })
  async findOne(@Param('id', ParseUUIDPipe) id: string, @Principal() principal: Principal): Promise<FunctionAnswer> {
    return this.answer(principal.accountId, await this.functionsService.describe(principal.accountId, id));
  }

  @Get(':id/code')
  @RequireScope('functions:read')
  @ApiOperation({
    summary: "The function's code, as a zip AWS Lambda takes",
    description:
      'A package as it was uploaded; inline code as the one-file package its pods run, `function.ts` or `function.py`. ' +
      'With javascript=true, inline Node.js code as JavaScript, `function.js`, transpiled as FF\'s runtime transpiles it before ' +
      "running it, which Lambda's Node.js runtime loads under the same handler; a package, and Python code, as they are",
  })
  @ApiQuery({ name: 'javascript', required: false, enum: ['true', 'false'] })
  @ApiProduces('application/zip')
  @ApiResponse({ status: 200, description: "The zip, named after the function: a character a function's name may no longer hold as _" })
  @ApiResponse({ status: 400, description: "javascript isn't true or false, or the inline code doesn't transpile, which never loaded on FF either" })
  async code(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('javascript') javascript: string | undefined,
    @Principal() principal: Principal,
  ): Promise<StreamableFile> {
    const { name, zip } = await this.functionsService.code(principal.accountId, id, { javascript: booleanQuery('javascript', javascript) });
    return new StreamableFile(zip, { type: 'application/zip', disposition: `attachment; filename="${codeFileName(name)}"`, length: zip.length });
  }

  @Get(':id/key-uses')
  @RequireScope('functions:read')
  @ApiOperation({
    summary: "What the function's keys used of the account's buckets, queues and mail",
    description:
      "Each bucket, queue or e-mail identity its keys reached through the S3 front door, the SQS endpoint or the SES endpoint, by which of the " +
      "service's operations, with the first and the last day, UTC: what an export's IAM role grants it, and no more. Noted once a day since " +
      '2026-10-31; a key replaced keeps its uses with its function',
  })
  @ApiResponse({ status: 200, type: FunctionKeyUsesView })
  async keyUsesOf(@Param('id', ParseUUIDPipe) id: string, @Principal() principal: Principal): Promise<FunctionKeyUsesView> {
    const function_ = await this.functionsService.findOne(principal.accountId, id);
    return { uses: await this.keyUses.of(function_.accountId, function_.id) };
  }

  @Put(':id')
  @RequireScope('functions:write')
  @RequireRole(...WRITERS)
  @RequireActiveAccount()
  @ApiOperation({ summary: 'Update a function' })
  @ApiResponse({ status: 200, description: 'Function updated successfully', type: Function })
  @ApiResponse({
    status: 409,
    description:
      "Another of the account's functions has the new name, and nothing changed. Should another function take it during the " +
      'rollout of a new version, that version stays live and the function keeps its name, which the message says',
  })
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() updateFunctionDto: UpdateFunctionDto,
    @Principal() principal: Principal,
  ): Promise<FunctionAnswer> {
    const { description, deadLetterTargetArn, tags, ...fields } = updateFunctionDto;
    const lambda = await this.lambdaFields(principal.accountId, { description, deadLetterTargetArn });
    return this.live(principal.accountId, await this.functionsService.startUpdate(principal.accountId, id, fields, lambda), tags);
  }

  @Delete(':id')
  @RequireScope('functions:write')
  @RequireRole(...WRITERS)
  @ApiOperation({ summary: 'Delete a function' })
  @ApiResponse({ status: 200, description: 'Function deleted successfully' })
  async remove(@Param('id', ParseUUIDPipe) id: string, @Principal() principal: Principal): Promise<void> {
    await this.functionsService.remove(principal.accountId, id);
  }

  @Post(':id/invoke')
  @Invocation() // the plan's invocation rate, not its rate of changes (D5)
  @RequireScope('functions:invoke')
  @RequireRole(...WRITERS)
  @RequireActiveAccount()
  @ApiOperation({
    summary: 'Invoke a function',
    description:
      "As AWS Lambda's Invoke, its invocation type in the header X-Amz-Invocation-Type or in invocationType: RequestResponse waits for the call; " +
      "Event keeps it in the function's queue and answers 202 with its request ID at once, then runs it, retried twice on the function's " +
      'failure (a minute, then two minutes later), with a backoff when throttled, for six hours at most, each attempt in the history under ' +
      'that request ID; DryRun only checks, and answers 204. qualifier names what runs, for each type: $LATEST, a version, or an alias; ' +
      '404 for one the function hasn\'t. The call is part of the trace X-Amzn-Trace-Id names, as X-Ray writes one, else of a new one: ' +
      'every answer gives it back in that header, and GET /traces/:id finds its calls.',
  })
  @ApiHeader({ name: 'X-Amz-Invocation-Type', required: false, enum: InvocationType })
  @ApiHeader({ name: 'X-Amzn-Trace-Id', required: false, description: "The trace the call is part of, as AWS X-Ray writes one: Root=1-<time>-<random>" })
  @ApiResponse({ status: 201, description: 'Function invoked successfully', type: FunctionInvocation })
  @ApiResponse({ status: 202, description: "Event: the call is kept, and runs without waiting; its attempts are in the function's history", type: AsyncInvocationView })
  @ApiResponse({ status: 204, description: 'DryRun: the call could be made; nothing ran' })
  @ApiResponse({
    status: 413,
    description:
      "The input is over AWS Lambda's limit as JSON, 6 MB for a call waited for, 1 MB for an Event: RequestEntityTooLargeException, as Lambda names it",
  })
  @ApiResponse({ status: 429, description: "Over the plan's invocations per second; or, for an Event, the account's messages hold the plan's limit together" })
  async invoke(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() invokeFunctionDto: InvokeFunctionDto,
    @Headers('x-amz-invocation-type') invocationType: string | undefined,
    @Headers(TRACE_HEADER) traceHeader: string | undefined,
    @Principal() principal: Principal,
    @Res({ passthrough: true }) response: Response,
  ): Promise<FunctionInvocation | AsyncInvocationView | void> {
    const type = invocationTypeOf(invocationType, invokeFunctionDto.invocationType);
    const { qualifier } = invokeFunctionDto;
    const traceId = traceOf(traceHeader);
    // Set before the call, so that a refusal or a failure gives the trace back too.
    response.setHeader(TRACE_HEADER, rootHeader(traceId));
    if (type === InvocationType.EVENT) {
      const queued = await this.asyncInvocations.queue(principal.accountId, id, invokeFunctionDto.input, qualifier, traceId);
      response.status(202);
      return queued;
    }
    if (type === InvocationType.DRY_RUN) {
      await this.asyncInvocations.dryRun(principal.accountId, id, invokeFunctionDto.input, qualifier);
      response.status(204);
      return;
    }
    return this.functionsService.invoke(principal.accountId, id, invokeFunctionDto.input, qualifier, traceId);
  }

  @Get(':id/invocations')
  @RequireScope('functions:read')
  @ApiOperation({
    summary: 'Get function invocations, newest first',
    description:
      "resource keeps the calls that named an alias or a version, $LATEST those that named neither; executedVersion those a version ran, or $LATEST, as CloudWatch's dimensions of Lambda's.",
  })
  @ApiResponse({ status: 200, description: 'List of function invocations', type: [FunctionInvocation] })
  async getInvocations(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() page: ListInvocationsQuery,
    @Principal() principal: Principal,
  ): Promise<{ invocations: FunctionInvocation[]; total: number }> {
    return this.functionsService.getInvocations(principal.accountId, id, page);
  }

  @Get(':id/logs')
  @RequireScope('logs:read')
  @ApiOperation({
    summary: "A page of the function's log lines, oldest first: the newest of the window, each with its instance, stream and call's request ID (P-43)",
    description:
      'Every member reads them, and an API key with logs:read. They come from the log store, which keeps them after their instance is gone, ' +
      "for the plan's log retention. A call's lines run from its START line to its REPORT. The window is start (or sinceSeconds) to end; q and " +
      'requestId narrow it; next leads to the older lines. 503 when the log store is unavailable.',
  })
  @ApiResponse({ status: 200, type: FunctionLogsView })
  @ApiResponse({ status: 503, description: 'The log store is unavailable: try again shortly' })
  logs(@Param('id', ParseUUIDPipe) id: string, @Query() query: FunctionLogsQuery, @Principal() principal: Principal): Promise<FunctionLogsView> {
    return this.functionsService.logs(principal.accountId, id, query);
  }

  @Get(':id/logs/stream')
  @RequireScope('logs:read')
  @ApiOperation({
    summary: "The function's live tail: its lines as Server-Sent Events, as the log store gets them (P-43)",
    description:
      'Every member, and an API key with logs:read. Each line comes as a message event whose data is the line, as in a page, about 5 s after it ' +
      'was written: the store waits for lines that reach it late. q and requestId narrow it. A ping event comes every 15 s; an end event after ' +
      "30 minutes, when the stream closes and the client opens another; an unavailable event if the log store can't start the tail or fails. " +
      "404 for another account's function comes as JSON, before the stream.",
  })
  @ApiProduces('text/event-stream')
  @ApiResponse({ status: 200, description: 'The event stream' })
  async logsStream(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: FunctionLogsStreamQuery,
    @Principal() principal: Principal,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const tail = new AbortController();
    // Every check first: another account's function is a JSON 404, before anything of the stream is sent.
    const events = await this.functionsService.liveLogs(principal.accountId, id, query, tail.signal);
    await sendEvents(res, events, () => tail.abort());
  }

  @Get(':id/secrets')
  @RequireScope('functions:read')
  @ApiOperation({
    summary: "The function's secrets: each one's name, and when it was set; never a value",
    description: 'Every member reads them, and an API key with functions:read. Nobody reads a value back, not even this API: the function alone does.',
  })
  @ApiResponse({ status: 200, type: SecretsView })
  listSecrets(@Param('id', ParseUUIDPipe) id: string, @Principal() principal: Principal): Promise<SecretsView> {
    return this.functionsService.listSecrets(principal.accountId, id);
  }

  @Patch(':id/secrets')
  @RequireScope('functions:write')
  @RequireRole(...WRITERS)
  @RequireActiveAccount()
  @ApiOperation({
    summary: 'Set secrets, and remove them with null',
    description:
      'The secrets named are set, or removed with null; the others stay. A change rolls out a new version, as a change of variables does, ' +
      'and the answer comes once it is live; a value already set, or a name already gone, changes nothing. Owners and developers, and an ' +
      'API key with functions:write.',
  })
  @ApiResponse({ status: 200, type: SecretsView })
  @ApiResponse({
    status: 400,
    description:
      "A name outside the rule or a variable's, or more than 4 KB with the variables; or the new version didn't start, and the previous one is still live",
  })
  updateSecrets(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateSecretsDto, @Principal() principal: Principal): Promise<SecretsView> {
    return this.functionsService.updateSecrets(principal.accountId, id, dto.secrets);
  }

  @Get(':id/scaling-config')
  @RequireScope('functions:read')
  @ApiOperation({ summary: 'Get function scaling configuration' })
  @ApiResponse({ status: 200, description: 'Scaling configuration details', type: ScalingConfig })
  async getScalingConfig(@Param('id', ParseUUIDPipe) id: string, @Principal() principal: Principal): Promise<ScalingConfig> {
    return this.functionsService.scalingConfig(await this.functionsService.findOne(principal.accountId, id));
  }

  @Put(':id/scaling-config')
  @RequireScope('functions:write')
  @RequireRole(...WRITERS)
  @RequireActiveAccount()
  @ApiOperation({ summary: 'Change how many instances a function may have' })
  @ApiResponse({ status: 200, description: 'The new scaling configuration', type: ScalingConfig })
  async updateScalingConfig(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() updateScalingConfigDto: UpdateScalingConfigDto,
    @Principal() principal: Principal,
  ): Promise<ScalingConfig> {
    return this.functionsService.updateScalingConfig(principal.accountId, id, updateScalingConfigDto);
  }
}
