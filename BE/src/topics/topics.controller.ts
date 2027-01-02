import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '../auth/principal';
import { RequireActiveAccount, RequireRole, RequireScope, WRITERS } from '../auth/route-rules';
import { CreateSubscriptionDto, CreateTopicDto, PublishMessageDto, PublishedMessageView, SubscriptionView, TopicView, UpdateSubscriptionDto, UpdateTopicDto } from './dto/topic.dto';
import { TopicsService } from './topics.service';

const NO_TOPIC = { status: 404, description: 'No such topic in the account' };
const NO_SUBSCRIPTION = { status: 404, description: 'No such subscription in the account' };

/**
 * Customers' topics (ADR 0021) in FF's API, beside the SNS endpoint, which
 * AWS's SDKs and CLI call: every member sees them; owners and developers make,
 * change and delete them, subscribe to them, and publish a message to try one.
 * Deleting needs no active account, as a queue's.
 */
@ApiTags('topics')
@Controller('topics')
export class TopicsController {
  constructor(private readonly topics: TopicsService) {}

  @Get()
  @RequireScope('topics:read')
  @ApiOperation({ summary: "The account's topics, each with its subscriptions counted" })
  @ApiResponse({ status: 200, type: [TopicView] })
  list(@Principal() principal: Principal): Promise<TopicView[]> {
    return this.topics.list(principal.accountId);
  }

  @Post()
  @RequireScope('topics:write')
  @RequireRole(...WRITERS)
  @RequireActiveAccount()
  @ApiOperation({
    summary: 'Make a topic',
    description: "As SNS's CreateTopic: its name the account's own. AWS's SDKs and CLI reach it by its ARN at the SNS endpoint, with one of the account's access keys (POST /storage-keys).",
  })
  @ApiResponse({ status: 201, type: TopicView })
  @ApiResponse({ status: 400, description: 'An attribute was refused, or the plan allows no more topics' })
  @ApiResponse({ status: 409, description: 'The account has a topic of that name' })
  create(@Body() dto: CreateTopicDto, @Principal() principal: Principal): Promise<TopicView> {
    return this.topics.create(principal, dto);
  }

  @Get(':name')
  @RequireScope('topics:read')
  @ApiOperation({ summary: 'A topic: its ARN, attributes, tags and subscriptions counted' })
  @ApiResponse({ status: 200, type: TopicView })
  @ApiResponse(NO_TOPIC)
  get(@Param('name') name: string, @Principal() principal: Principal): Promise<TopicView> {
    return this.topics.get(principal.accountId, name);
  }

  @Patch(':name')
  @RequireScope('topics:write')
  @RequireRole(...WRITERS)
  @ApiOperation({ summary: "Change a topic's attributes", description: "As SNS's SetTopicAttributes, several at once: what is given changes, the rest stays." })
  @ApiResponse({ status: 200, type: TopicView })
  @ApiResponse({ status: 400, description: 'An attribute was refused, and nothing changed' })
  @ApiResponse(NO_TOPIC)
  update(@Param('name') name: string, @Body() dto: UpdateTopicDto, @Principal() principal: Principal): Promise<TopicView> {
    return this.topics.update(principal, name, dto);
  }

  @Delete(':name')
  @HttpCode(204)
  @RequireScope('topics:write')
  @RequireRole(...WRITERS)
  @ApiOperation({ summary: 'Delete a topic', description: 'With its subscriptions, as SNS deletes one. What its queues have already stays there.' })
  @ApiResponse({ status: 204 })
  @ApiResponse(NO_TOPIC)
  async remove(@Param('name') name: string, @Principal() principal: Principal): Promise<void> {
    await this.topics.remove(principal, name);
  }

  @Post(':name/publish')
  @RequireScope('topics:write')
  @RequireRole(...WRITERS)
  @RequireActiveAccount()
  @ApiOperation({
    summary: 'Publish a message to a topic',
    description: "As SNS's Publish: once it is answered, the message is in every queue subscribed, and kept for every function subscribed, which is called with it within seconds. It counts as a request for each 64 KB, to the topic and to each queue it reaches.",
  })
  @ApiResponse({ status: 201, type: PublishedMessageView })
  @ApiResponse({ status: 400, description: 'The message was refused, as SNS would refuse it' })
  @ApiResponse({ status: 402, description: 'The account has no credit left' })
  @ApiResponse(NO_TOPIC)
  @ApiResponse({ status: 429, description: "The plan's room for messages is full: nothing was sent" })
  publish(@Param('name') name: string, @Body() dto: PublishMessageDto, @Principal() principal: Principal): Promise<PublishedMessageView> {
    return this.topics.publish(principal, name, dto);
  }

  @Get(':name/subscriptions')
  @RequireScope('topics:read')
  @ApiOperation({ summary: "A topic's subscriptions" })
  @ApiResponse({ status: 200, type: [SubscriptionView] })
  @ApiResponse(NO_TOPIC)
  subscriptions(@Param('name') name: string, @Principal() principal: Principal): Promise<SubscriptionView[]> {
    return this.topics.subscriptions(principal.accountId, name);
  }

  @Post(':name/subscriptions')
  @RequireScope('topics:write')
  @RequireRole(...WRITERS)
  @RequireActiveAccount()
  @ApiOperation({ summary: 'Subscribe to a topic', description: "As SNS's Subscribe: a queue of the account's gets each message published from then on. One subscribed already is answered as it is, and refused with other attributes." })
  @ApiResponse({ status: 201, type: SubscriptionView })
  @ApiResponse({ status: 400, description: 'The endpoint or an attribute was refused, or the plan allows the topic no more subscriptions' })
  @ApiResponse(NO_TOPIC)
  subscribe(@Param('name') name: string, @Body() dto: CreateSubscriptionDto, @Principal() principal: Principal): Promise<SubscriptionView> {
    return this.topics.subscribe(principal, name, dto);
  }
}

/** A subscription by its ID, the last part of its ARN. */
@ApiTags('topics')
@Controller('subscriptions')
export class SubscriptionsController {
  constructor(private readonly topics: TopicsService) {}

  @Get(':id')
  @RequireScope('topics:read')
  @ApiOperation({ summary: 'A subscription: its topic, what gets the messages, and how' })
  @ApiResponse({ status: 200, type: SubscriptionView })
  @ApiResponse(NO_SUBSCRIPTION)
  get(@Param('id', ParseUUIDPipe) id: string, @Principal() principal: Principal): Promise<SubscriptionView> {
    return this.topics.subscription(principal.accountId, id);
  }

  @Patch(':id')
  @RequireScope('topics:write')
  @RequireRole(...WRITERS)
  @ApiOperation({ summary: "Change a subscription's attributes", description: "As SNS's SetSubscriptionAttributes: what is given changes, the rest stays." })
  @ApiResponse({ status: 200, type: SubscriptionView })
  @ApiResponse({ status: 400, description: 'An attribute was refused' })
  @ApiResponse(NO_SUBSCRIPTION)
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateSubscriptionDto, @Principal() principal: Principal): Promise<SubscriptionView> {
    return this.topics.updateSubscription(principal, id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequireScope('topics:write')
  @RequireRole(...WRITERS)
  @ApiOperation({ summary: 'Delete a subscription', description: "As SNS's Unsubscribe: no message published from then on is sent to it." })
  @ApiResponse({ status: 204 })
  @ApiResponse(NO_SUBSCRIPTION)
  async remove(@Param('id', ParseUUIDPipe) id: string, @Principal() principal: Principal): Promise<void> {
    await this.topics.unsubscribe(principal, id);
  }
}
