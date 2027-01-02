import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, Length, Matches, Max, MaxLength, Min } from 'class-validator';
import { MessageAttributeDto } from '../../queues/dto/queue.dto';
import { IsTags, TAG_LIMITS } from '../../tags/tag-rules';
import { MAX_MESSAGE_BYTES, MIN_MESSAGE_BYTES, TOPIC_NAME } from '../sns-attributes';
import { FILTER_SCOPES, FilterScope } from '../../common/filter-policy';
import { SubscriptionProtocol } from '../topic-subscription.entity';
import { FIFO_SCOPES, FifoThroughputScope } from '../topic.entity';

const TOPIC_ARN = 'arn:aws:sns:tn-tunis-1:000000000001:orders';
const QUEUE_ARN = 'arn:aws:sqs:tn-tunis-1:000000000001:mail';
const DEAD_LETTER_ARN = 'arn:aws:sqs:tn-tunis-1:000000000001:mail-failed';

/** A topic's attributes and tags, as SNS's are named, each left as it is when not given. */
export class UpdateTopicDto {
  @ApiPropertyOptional({ example: 'Orders', maxLength: 100, description: "SNS's DisplayName: a name to show; empty for none" })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  displayName?: string;

  @ApiPropertyOptional({ example: true, description: "SNS's ContentBasedDeduplication, a FIFO topic's alone: a message published without a deduplication ID has its text's SHA-256 for one; false by default" })
  @IsOptional()
  @IsBoolean()
  contentBasedDeduplication?: boolean;

  @ApiPropertyOptional({ enum: FIFO_SCOPES, description: "SNS's FifoThroughputScope, a FIFO topic's alone: whether a deduplication ID is the whole topic's, by default, or its group's" })
  @IsOptional()
  @IsIn(FIFO_SCOPES)
  fifoThroughputScope?: FifoThroughputScope;

  @ApiPropertyOptional({ enum: ['1', '2'], description: "SNS's SignatureVersion: how its messages are signed, 1, by default, with SHA1, and 2 with SHA256" })
  @IsOptional()
  @IsIn(['1', '2'])
  signatureVersion?: '1' | '2';

  @ApiPropertyOptional({ example: 262_144, minimum: MIN_MESSAGE_BYTES, maximum: MAX_MESSAGE_BYTES, description: "SNS's MaximumMessageSize, in bytes: a message and its attributes together; 262144 by default" })
  @IsOptional()
  @IsInt()
  @Min(MIN_MESSAGE_BYTES)
  @Max(MAX_MESSAGE_BYTES)
  maximumMessageSize?: number;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    nullable: true,
    example: { http: { defaultHealthyRetryPolicy: { minDelayTarget: 5, maxDelayTarget: 300, numRetries: 10, backoffFunction: 'exponential' } } },
    description: "SNS's DeliveryPolicy: how a message is tried again at an address that failed it, how fast messages go there, and what type the request says its body has; null for SNS's own way, three more tries, twenty seconds apart",
  })
  @IsOptional()
  @IsObject()
  deliveryPolicy?: Record<string, unknown> | null;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    nullable: true,
    description: "SNS's Policy, a JSON document with a Statement, 20 KB at most: kept and given back for the move to AWS, without effect on FF, where an access key of the account says what it reaches; null for the one SNS gives every topic",
  })
  @IsOptional()
  @IsObject()
  policy?: Record<string, unknown> | null;

  @ApiPropertyOptional({
    description:
      `Its tags, as SNS's: ${TAG_LIMITS.perResource} at most, a key of ${TAG_LIMITS.keyLength} characters, a value of ${TAG_LIMITS.valueLength}. ` +
      "A new topic's, as CreateTopic's; on a change, those sent replace them all, {} removing them",
    type: 'object',
    additionalProperties: { type: 'string' },
    example: { team: 'orders' },
  })
  @IsOptional()
  @IsTags()
  tags?: Record<string, string>;
}

/** POST /topics: a topic to make. */
export class CreateTopicDto extends UpdateTopicDto {
  @ApiProperty({ example: 'orders', description: "Its name, the account's own: 1 to 256 letters, digits, hyphens and underscores; one that ends with .fifo is a FIFO topic's" })
  @IsString()
  @Matches(TOPIC_NAME, { message: "name must be 1 to 256 letters, digits, hyphens and underscores, a FIFO topic's ending with .fifo" })
  name: string;
}

/** How many subscriptions a topic has, as SNS counts them. */
export class SubscriptionCountsView {
  @ApiProperty({ example: 2, description: 'Those that get its messages' }) confirmed: number;
  @ApiProperty({ example: 0, description: 'Those that wait for their address to confirm them' }) pending: number;
  @ApiProperty({ example: 1, description: 'Those deleted since the topic was made' }) deleted: number;
}

export class TopicView {
  @ApiProperty({ example: 'orders' }) name: string;
  @ApiProperty({ example: TOPIC_ARN, description: "Its ARN, which AWS's SDKs and CLI name it by" }) arn: string;
  @ApiProperty({ example: false, description: 'Whether it is a FIFO topic: the messages of a group are in one order in every queue subscribed, and one published again within five minutes goes to none' }) fifoTopic: boolean;
  @ApiProperty({ example: false }) contentBasedDeduplication: boolean;
  @ApiProperty({ enum: FIFO_SCOPES }) fifoThroughputScope: FifoThroughputScope;
  @ApiProperty({ example: 'Orders' }) displayName: string;
  @ApiProperty({ enum: ['1', '2'] }) signatureVersion: '1' | '2';
  @ApiProperty({ example: 262_144 }) maximumMessageSize: number;
  @ApiProperty({ type: 'object', additionalProperties: true, nullable: true, description: "Null when it has SNS's own" }) deliveryPolicy: Record<string, unknown> | null;
  @ApiProperty({ type: 'object', additionalProperties: true, nullable: true, description: 'Null when it has the one SNS gives every topic' }) policy: Record<string, unknown> | null;
  @ApiProperty({ type: SubscriptionCountsView }) subscriptions: SubscriptionCountsView;
  @ApiPropertyOptional({ type: 'object', additionalProperties: { type: 'string' }, example: { team: 'orders' }, description: 'In the answer of one topic, not in the list' }) tags?: Record<string, string>;
  @ApiProperty() createdAt: Date;
  @ApiProperty() updatedAt: Date;
}

/** A subscription's attributes, each left as it is when not given. */
export class UpdateSubscriptionDto {
  @ApiPropertyOptional({ example: true, description: "SNS's RawMessageDelivery: the message alone, with its attributes, rather than SNS's JSON around it; false by default, and for a function always" })
  @IsOptional()
  @IsBoolean()
  rawMessageDelivery?: boolean;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    nullable: true,
    example: { store: ['tunis', 'sfax'], price: [{ numeric: ['>=', 100] }] },
    description: "SNS's FilterPolicy: the messages it gets, those that each key named takes, by one of its values; null for every message. In effect at the next publish",
  })
  @IsOptional()
  @IsObject()
  filterPolicy?: Record<string, unknown> | null;

  @ApiPropertyOptional({ enum: FILTER_SCOPES, description: "What the filter policy reads: the messages' attributes, by default, or their body, a JSON object" })
  @IsOptional()
  @IsIn(FILTER_SCOPES)
  filterPolicyScope?: FilterScope;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    nullable: true,
    example: { healthyRetryPolicy: { numRetries: 5 }, throttlePolicy: { maxReceivesPerSecond: 10 } },
    description: "SNS's DeliveryPolicy, an address's alone, in place of its topic's; null for the topic's",
  })
  @IsOptional()
  @IsObject()
  deliveryPolicy?: Record<string, unknown> | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: DEAD_LETTER_ARN,
    description: "The queue its RedrivePolicy names, one of the account's, FIFO when the subscription is a FIFO queue's: where a message goes that can't be delivered; null for nowhere, and such a message is lost",
  })
  @IsOptional()
  @IsString()
  @Length(1, 2048)
  deadLetterQueueArn?: string | null;
}

/** POST /topics/:name/subscriptions: what gets the topic's messages, and how. */
export class CreateSubscriptionDto extends UpdateSubscriptionDto {
  @ApiProperty({
    enum: ['sqs', 'lambda', 'https'],
    description: "What gets the messages, of a FIFO topic queues alone: sqs, a queue of the account's; lambda, a function of its, called with SNS's event without anyone waiting; https, an address, which FF posts to once it has confirmed the subscription",
  })
  @IsString()
  @MaxLength(50)
  protocol: string;

  @ApiProperty({ example: QUEUE_ARN, description: "A queue of the account's, a FIFO one for a FIFO topic alone, or a function of its, a version or an alias of it, by its ARN; or an https:// address" })
  @IsString()
  @Length(1, 2048)
  endpoint: string;
}

export class SubscriptionView {
  @ApiProperty({ example: '0d6bd1b5-6c5c-4c7e-9df4-5b1b7e7a3a51' }) id: string;
  @ApiProperty({ example: `${TOPIC_ARN}:0d6bd1b5-6c5c-4c7e-9df4-5b1b7e7a3a51` }) arn: string;
  @ApiProperty({ example: 'orders', description: "Its topic's name" }) topic: string;
  @ApiProperty({ enum: ['sqs', 'lambda', 'https'] }) protocol: SubscriptionProtocol;
  @ApiProperty({ example: QUEUE_ARN }) endpoint: string;
  @ApiProperty({ enum: ['pending', 'confirmed'], description: 'pending while it waits for its address to confirm it, two days at most: it gets no message yet' }) status: 'pending' | 'confirmed';
  @ApiProperty() rawMessageDelivery: boolean;
  @ApiProperty({ type: 'object', additionalProperties: true, nullable: true, description: 'Null when it gets every message' }) filterPolicy: Record<string, unknown> | null;
  @ApiProperty({ enum: FILTER_SCOPES }) filterPolicyScope: FilterScope;
  @ApiProperty({ type: 'object', additionalProperties: true, nullable: true, description: "Null when it has its topic's" }) deliveryPolicy: Record<string, unknown> | null;
  @ApiProperty({ type: String, nullable: true, example: DEAD_LETTER_ARN }) deadLetterQueueArn: string | null;
  @ApiProperty() createdAt: Date;
}

/** POST /topics/:name/publish: a message, as SNS's Publish takes one. */
export class PublishMessageDto {
  @ApiProperty({ example: '{"order": 1042}', description: "The message, text within the topic's largest" })
  @IsString()
  @MaxLength(MAX_MESSAGE_BYTES)
  message: string;

  @ApiPropertyOptional({ example: 'A new order', maxLength: 100, description: 'A line of text, which SNS\'s JSON gives beside the message' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  subject?: string;

  @ApiPropertyOptional({ enum: ['json'], description: 'json: the message is a JSON object with a text for each protocol it names, and a default one' })
  @IsOptional()
  @IsIn(['json'])
  messageStructure?: 'json';

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { $ref: '#/components/schemas/MessageAttributeDto' },
    example: { item: { dataType: 'String', stringValue: 'harissa' } },
    description: 'Its attributes, by name',
  })
  @IsOptional()
  @IsObject()
  attributes?: Record<string, MessageAttributeDto>;

  @ApiPropertyOptional({ example: 'customer-42', maxLength: 128, description: 'The group it is in: a FIFO topic needs it, and keeps its order; the queues of another deal their messages out fairly by it' })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  messageGroupId?: string;

  @ApiPropertyOptional({ example: 'order-1042', maxLength: 128, description: "For a FIFO topic alone: a message published with the same one within five minutes goes to no subscription; by default the text's SHA-256, where the topic has contentBasedDeduplication" })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  deduplicationId?: string;
}

export class PublishedMessageView {
  @ApiProperty({ example: '5b3d1c1e-6a35-4a5e-9d6a-0c5f6f0b6a11', description: "The message's ID, which SNS's JSON gives each subscriber" }) messageId: string;
  @ApiPropertyOptional({ example: '00000000000000001042', description: "A FIFO topic's number for it, which grows within its group" }) sequenceNumber?: string;
}
