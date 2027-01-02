/**
 * SNS's 42 operations, as its model has them (the spec beside sns-api-model):
 * the 19 that topics need, and the 23 of its other services, each refused by
 * name, saying why.
 */

/** The operations on topics, their subscriptions, messages, tags and permissions. */
export const SNS_OPERATIONS = [
  'AddPermission',
  'ConfirmSubscription',
  'CreateTopic',
  'DeleteTopic',
  'GetSubscriptionAttributes',
  'GetTopicAttributes',
  'ListSubscriptions',
  'ListSubscriptionsByTopic',
  'ListTagsForResource',
  'ListTopics',
  'Publish',
  'PublishBatch',
  'RemovePermission',
  'SetSubscriptionAttributes',
  'SetTopicAttributes',
  'Subscribe',
  'TagResource',
  'Unsubscribe',
  'UntagResource',
] as const;

export type SnsOperation = (typeof SNS_OPERATIONS)[number];

/** Whether an Action is one of the 19. */
export const isSnsOperation = (action: string): action is SnsOperation => (SNS_OPERATIONS as readonly string[]).includes(action);

const SMS = 'FF sends no text messages';
const MOBILE_PUSH = "FF sends no notifications to phones' apps";
const DATA_PROTECTION = "FF doesn't search messages for personal data, which AWS no longer offers new customers either";

/** SNS's other operations, and why FF has none of them. */
export const REFUSED_OPERATIONS: ReadonlyMap<string, string> = new Map([
  ...[
    'CheckIfPhoneNumberIsOptedOut',
    'CreateSMSSandboxPhoneNumber',
    'DeleteSMSSandboxPhoneNumber',
    'GetSMSAttributes',
    'GetSMSSandboxAccountStatus',
    'ListOriginationNumbers',
    'ListPhoneNumbersOptedOut',
    'ListSMSSandboxPhoneNumbers',
    'OptInPhoneNumber',
    'SetSMSAttributes',
    'VerifySMSSandboxPhoneNumber',
  ].map((name) => [name, SMS] as const),
  ...[
    'CreatePlatformApplication',
    'CreatePlatformEndpoint',
    'DeleteEndpoint',
    'DeletePlatformApplication',
    'GetEndpointAttributes',
    'GetPlatformApplicationAttributes',
    'ListEndpointsByPlatformApplication',
    'ListPlatformApplications',
    'SetEndpointAttributes',
    'SetPlatformApplicationAttributes',
  ].map((name) => [name, MOBILE_PUSH] as const),
  ...['GetDataProtectionPolicy', 'PutDataProtectionPolicy'].map((name) => [name, DATA_PROTECTION] as const),
]);
