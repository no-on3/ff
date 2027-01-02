import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, Length, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';
import { IsTags, TAG_LIMITS } from '../../tags/tag-rules';
import { MAX_MOVES_PER_SECOND, MoveTaskStatus } from '../queue-move-task.entity';
import { QUEUE_NAME } from '../sqs-attributes';

const POLICY_EXAMPLE = {
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Principal: { Service: 's3.amazonaws.com' }, Action: 'sqs:SendMessage', Resource: 'arn:aws:sqs:tn-tunis-1:000000000001:orders' }],
};

/** SQS's redrive policy: after maxReceiveCount receives, a message goes to the dead-letter queue its ARN names. */
export class RedrivePolicyDto {
  @ApiProperty({ example: 'arn:aws:sqs:tn-tunis-1:000000000001:orders-dlq', description: "The dead-letter queue: another queue of the account's, by its ARN" })
  @IsString()
  @MaxLength(256)
  deadLetterTargetArn: string;

  @ApiProperty({ example: 5, minimum: 1, maximum: 1000, description: 'How many times a message is received before it goes there' })
  @IsInt()
  @Min(1)
  @Max(1000)
  maxReceiveCount: number;
}

/** SQS's redrive allow policy: which queues may use this one as their dead-letter queue. */
export class RedriveAllowPolicyDto {
  @ApiProperty({ enum: ['allowAll', 'denyAll', 'byQueue'], example: 'byQueue', description: 'Every queue of the account, none, or those of sourceQueueArns' })
  @IsIn(['allowAll', 'denyAll', 'byQueue'])
  redrivePermission: 'allowAll' | 'denyAll' | 'byQueue';

  @ApiPropertyOptional({ type: [String], maxItems: 10, example: ['arn:aws:sqs:tn-tunis-1:000000000001:orders'], description: "With byQueue alone: the ARNs of the queues that may, 10 at most" })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @IsString({ each: true })
  sourceQueueArns?: string[];
}

/** A queue's attributes, as SQS's are named, each left as it is when not given. */
export class QueueAttributesDto {
  @ApiPropertyOptional({ example: 30, minimum: 0, maximum: 43_200, description: 'SQS\'s VisibilityTimeout, in seconds: how long a message received is hidden; 30 by default' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(43_200)
  visibilityTimeout?: number;

  @ApiPropertyOptional({ example: 345_600, minimum: 60, maximum: 1_209_600, description: "SQS's MessageRetentionPeriod, in seconds: how long a message is kept; 4 days by default" })
  @IsOptional()
  @IsInt()
  @Min(60)
  @Max(1_209_600)
  messageRetentionPeriod?: number;

  @ApiPropertyOptional({ example: 0, minimum: 0, maximum: 900, description: "SQS's DelaySeconds: how long a new message waits before it can be received" })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(900)
  delaySeconds?: number;

  @ApiPropertyOptional({ example: 1_048_576, minimum: 1024, maximum: 1_048_576, description: "SQS's MaximumMessageSize, in bytes: a message's body and attributes together" })
  @IsOptional()
  @IsInt()
  @Min(1024)
  @Max(1_048_576)
  maximumMessageSize?: number;

  @ApiPropertyOptional({ example: 0, minimum: 0, maximum: 20, description: "SQS's ReceiveMessageWaitTimeSeconds: how long a receive that names no wait waits for a message" })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(20)
  receiveMessageWaitTimeSeconds?: number;

  @ApiPropertyOptional({ type: RedrivePolicyDto, nullable: true, description: "SQS's RedrivePolicy; null removes it" })
  @IsOptional()
  @ValidateNested()
  @Type(() => RedrivePolicyDto)
  redrivePolicy?: RedrivePolicyDto | null;

  @ApiPropertyOptional({
    type: RedriveAllowPolicyDto,
    nullable: true,
    description: "SQS's RedriveAllowPolicy: which queues may use this one as their dead-letter queue, checked when their redrive policy is set; any may without one; null removes it",
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => RedriveAllowPolicyDto)
  redriveAllowPolicy?: RedriveAllowPolicyDto | null;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    nullable: true,
    example: POLICY_EXAMPLE,
    description: "SQS's Policy, a JSON document with a Statement, 20 KB at most: kept and given back for the move to AWS, without effect on FF, where an access key of the account says what it reaches; null removes it",
  })
  @IsOptional()
  @IsObject()
  policy?: Record<string, unknown> | null;

  @ApiPropertyOptional({
    example: true,
    description: "On a FIFO queue alone, SQS's ContentBasedDeduplication: a message sent without a deduplication ID gets its body's SHA-256; false by default, each message then needing its own",
  })
  @IsOptional()
  @IsBoolean()
  contentBasedDeduplication?: boolean;

  @ApiPropertyOptional({
    enum: ['queue', 'messageGroup'],
    description: "On a FIFO queue alone, SQS's DeduplicationScope: whether one deduplication ID is one message in the whole queue, by default, or in each group",
  })
  @IsOptional()
  @IsIn(['queue', 'messageGroup'])
  deduplicationScope?: 'queue' | 'messageGroup';

  @ApiPropertyOptional({
    enum: ['perQueue', 'perMessageGroupId'],
    description: "On a FIFO queue alone, SQS's FifoThroughputLimit, perMessageGroupId with the scope messageGroup alone: kept and given back, without effect on FF, where the plan's requests a second are the account's",
  })
  @IsOptional()
  @IsIn(['perQueue', 'perMessageGroupId'])
  fifoThroughputLimit?: 'perQueue' | 'perMessageGroupId';
}

/** A queue's attributes and its tags, which a make and a change take. */
class QueueAttributesAndTagsDto extends QueueAttributesDto {
  @ApiPropertyOptional({
    description:
      `Its tags, as SQS's: ${TAG_LIMITS.perResource} at most, a key of ${TAG_LIMITS.keyLength} characters, a value of ${TAG_LIMITS.valueLength}. ` +
      "A new queue's, as CreateQueue's; on a change, those sent replace them all, {} removing them, as a template's deploy gives them",
    type: 'object',
    additionalProperties: { type: 'string' },
    example: { team: 'orders' },
  })
  @ValidateIf((_dto, value) => value !== undefined)
  @IsTags()
  tags?: Record<string, string>;
}

/** POST /queues. */
export class CreateQueueDto extends QueueAttributesAndTagsDto {
  @ApiProperty({
    example: 'orders',
    description: "The queue's name, SQS's rule: 1 to 80 letters, digits, hyphens or underscores, the account's own. One ending with .fifo makes a FIFO queue, as orders.fifo, within the plan's fifoQueues",
  })
  @IsString()
  @Length(1, 80)
  @Matches(QUEUE_NAME, { message: "name must be 1 to 80 letters, digits, hyphens or underscores, as an SQS queue's name, a FIFO queue's ending with .fifo" })
  name: string;
}

/** PATCH /queues/:name: the attributes given change, the others stay, as SQS's SetQueueAttributes. */
export class UpdateQueueDto extends QueueAttributesAndTagsDto {}

/** A queue's messages, as SQS counts them, roughly. */
export class QueueMessagesView {
  @ApiProperty({ example: 3, description: "That can be received now: SQS's ApproximateNumberOfMessages" })
  available: number;

  @ApiProperty({ example: 1, description: "Received and hidden for their visibility timeout: ApproximateNumberOfMessagesNotVisible" })
  inFlight: number;

  @ApiProperty({ example: 0, description: 'Waiting for their delay: ApproximateNumberOfMessagesDelayed' })
  delayed: number;
}

/** A FIFO queue's groups of messages. */
export class QueueGroupsView {
  @ApiProperty({ example: 12, description: 'Those that have messages' })
  total: number;

  @ApiProperty({ example: 2, description: 'Those of them with a message received and hidden: no other receive gets their messages meanwhile' })
  inFlight: number;
}

/** A queue, as the API shows it. */
export class QueueView {
  @ApiProperty({ example: 'orders' })
  name: string;

  @ApiProperty({ example: 'https://sqs.ffunc.cloud/000000000001/orders', description: "Its URL, which SQS's requests name, under the SQS endpoint" })
  url: string;

  @ApiProperty({ example: 'arn:aws:sqs:tn-tunis-1:000000000001:orders', description: 'Its ARN, as a redrive policy or a destination names it' })
  arn: string;

  @ApiProperty({ example: 30 })
  visibilityTimeout: number;

  @ApiProperty({ example: 345_600 })
  messageRetentionPeriod: number;

  @ApiProperty({ example: 0 })
  delaySeconds: number;

  @ApiProperty({ example: 1_048_576 })
  maximumMessageSize: number;

  @ApiProperty({ example: 0 })
  receiveMessageWaitTimeSeconds: number;

  @ApiProperty({ type: RedrivePolicyDto, nullable: true })
  redrivePolicy: RedrivePolicyDto | null;

  @ApiProperty({ type: RedriveAllowPolicyDto, nullable: true, description: 'Which queues may use this one as their dead-letter queue; null: any of the account' })
  redriveAllowPolicy: RedriveAllowPolicyDto | null;

  @ApiProperty({ type: 'object', additionalProperties: true, nullable: true, example: POLICY_EXAMPLE, description: "SQS's Policy, kept without effect" })
  policy: Record<string, unknown> | null;

  @ApiProperty({ example: false, description: "Whether it is a FIFO queue, as its name's ending says: each group's messages received in the order they were sent, and one sent again within five minutes kept once" })
  fifoQueue: boolean;

  @ApiPropertyOptional({ example: false, description: "A FIFO queue's alone, as the two after it" })
  contentBasedDeduplication?: boolean;

  @ApiPropertyOptional({ enum: ['queue', 'messageGroup'] })
  deduplicationScope?: 'queue' | 'messageGroup';

  @ApiPropertyOptional({ enum: ['perQueue', 'perMessageGroupId'], description: 'Kept without effect' })
  fifoThroughputLimit?: 'perQueue' | 'perMessageGroupId';

  @ApiPropertyOptional({ type: 'object', additionalProperties: { type: 'string' }, example: { team: 'orders' }, description: "Its tags, in a queue's own answer, as SQS's ListQueueTags gives them; not in the list" })
  tags?: Record<string, string>;

  @ApiProperty({ type: QueueMessagesView })
  messages: QueueMessagesView;

  @ApiPropertyOptional({ type: QueueGroupsView, description: "A FIFO queue's groups, in its own answer; not in the list" })
  groups?: QueueGroupsView;

  @ApiProperty({ example: 2_048, description: 'What its messages hold together, in bytes, as the plan counts them' })
  sizeBytes: number;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;
}

/** A message attribute, as SQS's: its type, and a string, or binary in base64. */
export class MessageAttributeDto {
  @ApiProperty({ example: 'String', description: 'String, Number or Binary, with a custom part if any, as String.json' })
  @IsString()
  dataType: string;

  @ApiPropertyOptional({ example: 'harissa' })
  @IsOptional()
  @IsString()
  stringValue?: string;

  @ApiPropertyOptional({ example: 'iVBORw==', description: 'For a Binary type: its bytes, in base64' })
  @IsOptional()
  @IsString()
  binaryValue?: string;
}

/** POST /queues/:name/messages: a message to send, as SQS's SendMessage takes one. */
export class SendMessageDto {
  @ApiProperty({ example: '{"order": 42}', description: "Its body: text of at least a character, up to the queue's maximum message size with its attributes" })
  @IsString()
  body: string;

  @ApiPropertyOptional({ type: 'object', additionalProperties: { $ref: '#/components/schemas/MessageAttributeDto' }, description: 'Its attributes, a hundred at most, by name' })
  @IsOptional()
  @IsObject()
  attributes?: Record<string, MessageAttributeDto>;

  @ApiPropertyOptional({
    example: 'customer-42',
    maxLength: 128,
    description: "Its group, as SQS's MessageGroupId: letters, digits and punctuation, given back when the message is received. A FIFO queue needs one and keeps its order; a standard queue's order it doesn't change",
  })
  @IsOptional()
  @IsString()
  messageGroupId?: string;

  @ApiPropertyOptional({
    example: 'order-42',
    maxLength: 128,
    description: "On a FIFO queue alone, SQS's MessageDeduplicationId: one sent again within five minutes is answered as the first one was, and not kept. Needed unless the queue has contentBasedDeduplication",
  })
  @IsOptional()
  @IsString()
  messageDeduplicationId?: string;

  @ApiPropertyOptional({ example: 0, minimum: 0, maximum: 900, description: "How long it waits before it can be received; the queue's delay without it, the only one a FIFO queue takes" })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(900)
  delaySeconds?: number;
}

/** A message sent: its ID, and the MD5 sums SQS answers. */
export class SentMessageView {
  @ApiProperty({ example: '6b5a8a52-6f0b-4c3e-9d4e-3c4b8f1e2a77' })
  messageId: string;

  @ApiProperty({ example: '0f4a0b7c3c2d5f0e1a9b8c7d6e5f4a3b' })
  md5OfBody: string;

  @ApiPropertyOptional({ example: '10000000000000000042', description: "On a FIFO queue, SQS's SequenceNumber, which grows within a group. For a message sent again, it and the ID are the first one's" })
  sequenceNumber?: string;
}

/** POST /queues/:name/receive: as SQS's ReceiveMessage. */
export class ReceiveMessagesDto {
  @ApiPropertyOptional({ example: 10, minimum: 1, maximum: 10, default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10)
  maxMessages?: number;

  @ApiPropertyOptional({ example: 30, minimum: 0, maximum: 43_200, description: "How long each is hidden from other receives; the queue's visibility timeout without it" })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(43_200)
  visibilityTimeout?: number;

  @ApiPropertyOptional({ example: 0, minimum: 0, maximum: 20, description: "A long poll: how long to wait for a message when there is none; the queue's wait without it" })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(20)
  waitTimeSeconds?: number;

  @ApiPropertyOptional({
    maxLength: 128,
    description: "On a FIFO queue alone, SQS's ReceiveRequestAttemptId: a receive asked again under it within five minutes, as after a lost answer, gives the same messages under the same receipt handles",
  })
  @IsOptional()
  @IsString()
  receiveRequestAttemptId?: string;
}

/** A message received: as it was sent, with the receipt handle that deletes it. */
export class ReceivedMessageView {
  @ApiProperty({ example: '6b5a8a52-6f0b-4c3e-9d4e-3c4b8f1e2a77' })
  messageId: string;

  @ApiProperty({ description: 'This receive\'s handle: DELETE /queues/:name/messages/:receiptHandle deletes the message with it, until it is received again' })
  receiptHandle: string;

  @ApiProperty({ example: '{"order": 42}' })
  body: string;

  @ApiProperty({ type: 'object', additionalProperties: { $ref: '#/components/schemas/MessageAttributeDto' } })
  attributes: Record<string, MessageAttributeDto>;

  @ApiPropertyOptional({ example: 'customer-42', description: 'The group it was sent with, if any' })
  messageGroupId?: string;

  @ApiPropertyOptional({ example: 'order-42', description: "On a FIFO queue, its deduplication ID, as sent or made from its body" })
  messageDeduplicationId?: string;

  @ApiPropertyOptional({ example: '10000000000000000042', description: "On a FIFO queue, SQS's SequenceNumber, which grows within its group" })
  sequenceNumber?: string;

  @ApiPropertyOptional({
    example: 'arn:aws:sqs:tn-tunis-1:000000000001:orders',
    description: "In a dead-letter queue, SQS's DeadLetterQueueSourceArn: the queue it came from; not for a message sent straight to it",
  })
  sourceQueueArn?: string;

  @ApiProperty({ example: 1, description: 'How many times it was received, this time included, in the queue it came from too' })
  receiveCount: number;

  @ApiProperty({ example: 'AKFF7Q2MLKX4RTZB3W5N', description: 'Who sent it: an access key, an API key or a user, or a function\'s ARN for its destination records' })
  senderId: string;

  @ApiProperty()
  sentAt: Date;
}

/** A queue that uses another as its dead-letter queue. */
export class DeadLetterSourceView {
  @ApiProperty({ example: 'orders' })
  name: string;

  @ApiProperty({ example: 'arn:aws:sqs:tn-tunis-1:000000000001:orders' })
  arn: string;

  @ApiProperty({ example: 5, description: 'How many receives a message has there before it comes here' })
  maxReceiveCount: number;
}

/** A move of a dead-letter queue's messages, as SQS's StartMessageMoveTask takes one. */
export class StartMoveDto {
  @ApiPropertyOptional({
    example: 'arn:aws:sqs:tn-tunis-1:000000000001:orders',
    description: "The queue they go to, by its ARN; each to the queue it came from without one, which a message sent straight to the dead-letter queue hasn't",
  })
  @IsOptional()
  @IsString()
  @MaxLength(256)
  destinationArn?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: MAX_MOVES_PER_SECOND, example: 10, description: 'The most messages moved in a second; as fast as they go without it' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_MOVES_PER_SECOND)
  maxNumberOfMessagesPerSecond?: number;
}

/** A move of a dead-letter queue's messages, running or ended. */
export class MoveTaskView {
  @ApiProperty({ example: '5f0c6f0e-5a07-4a3a-9a53-0d1f6a3b7c11' })
  id: string;

  @ApiProperty({ enum: ['RUNNING', 'COMPLETED', 'CANCELLED', 'FAILED'], example: 'RUNNING' })
  status: MoveTaskStatus;

  @ApiProperty({ type: String, nullable: true, example: null, description: 'The queue the messages go to; null: each to the queue it came from' })
  destinationArn: string | null;

  @ApiProperty({ type: Number, nullable: true, example: 10, description: 'The most messages moved in a second; null: as fast as they go' })
  maxNumberOfMessagesPerSecond: number | null;

  @ApiProperty({ example: 12, description: 'The messages moved so far, which stay moved whatever the end' })
  moved: number;

  @ApiProperty({ example: 40, description: 'The messages the queue held when it started' })
  toMove: number;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description:
      "Why it failed: CouldNotDetermineMessageSource, a message sent straight to the dead-letter queue, with no destination given; AWS.SimpleQueueService.NonExistentQueue, a queue that isn't there any more; AccessDenied, one the access key that started it doesn't name; TaskTimedOut, after 36 hours",
  })
  failureReason: string | null;

  @ApiProperty()
  startedAt: Date;

  @ApiProperty({ type: Date, nullable: true })
  endedAt: Date | null;
}
