import type { AccountCredit } from './credits';

/**
 * Accounts, as the admin routes give them (P-71). The statuses and the status
 * changes mirror the backend's (AccountStatus, and STATUS_CHANGES in
 * BE/src/admin/account-status-changes.ts): contract.test.ts compares them.
 */
export type AccountStatus = 'pending' | 'active' | 'rejected' | 'suspended' | 'closed';

export const ACCOUNT_STATUSES: Array<{ value: AccountStatus; label: string }> = [
  { value: 'pending', label: 'Waiting for approval' },
  { value: 'active', label: 'Active' },
  { value: 'rejected', label: 'Not approved' },
  { value: 'suspended', label: 'Suspended' },
  { value: 'closed', label: 'Closed' },
];

export const statusLabel = (status: string): string => ACCOUNT_STATUSES.find((known) => known.value === status)?.label ?? status;

export type StatusChange = 'approve' | 'reject' | 'suspend' | 'reactivate' | 'close';

export interface StatusChangeInfo {
  from: AccountStatus[];
  to: AccountStatus;
  /** The button. */
  label: string;
  /** Once it is done. */
  done: string;
  /** What it does, said in its dialog. */
  effect: string;
  /** Whether it stops the account: the dialog says why it matters, and the e-mail gives the reason. */
  stops: boolean;
}

export const STATUS_CHANGES: Record<StatusChange, StatusChangeInfo> = {
  approve: { from: ['pending'], to: 'active', label: 'Approve', done: 'Approved', effect: 'It can deploy and invoke functions.', stops: false },
  reject: { from: ['pending'], to: 'rejected', label: 'Reject', done: 'Rejected', effect: "It won't be able to deploy or invoke functions.", stops: true },
  suspend: {
    from: ['active'],
    to: 'suspended',
    label: 'Suspend',
    done: 'Suspended',
    effect: "Its functions scale to zero at once (a call under way finishes first), and it can't deploy or invoke until it is reactivated. Nothing is deleted.",
    stops: true,
  },
  reactivate: {
    from: ['suspended'],
    to: 'active',
    label: 'Reactivate',
    done: 'Reactivated',
    effect: 'It can deploy and invoke again. Functions with warm instances get them back; the others start at their next call.',
    stops: false,
  },
  close: {
    from: ['pending', 'active', 'rejected', 'suspended'],
    to: 'closed',
    label: 'Close',
    done: 'Closed',
    effect:
      "Its functions stop, and it can't deploy or invoke again: closing is final. Its functions, their history and logs are deleted once the notice period set in Settings has passed; its usage, payments and invoices are kept.",
    stops: true,
  },
};

/** The changes that apply to an account in this status, in the order of their buttons. */
export const changesFor = (status: AccountStatus): StatusChange[] =>
  (Object.keys(STATUS_CHANGES) as StatusChange[]).filter((change) => STATUS_CHANGES[change].from.includes(status));

/** What the account's owners learn of the operator's reason (P-71). */
export const ownersSee = (change: StatusChange): string =>
  STATUS_CHANGES[change].stops
    ? 'The owners get an e-mail that gives your reason, and see it in their audit log.'
    : 'The owners get an e-mail, and see your reason in their audit log.';

/** What the page says once a change is made. */
export const changedNotice = (change: StatusChange): string => `${STATUS_CHANGES[change].done}: the owners got an e-mail.`;

export interface AccountPerson {
  email: string;
  name: string | null;
}

/** An account in GET /admin/accounts. */
export interface AccountSummary {
  id: string;
  name: string;
  status: AccountStatus;
  planId: string;
  country: string;
  taxId: string | null;
  useCase: string | null;
  internetEgress: boolean;
  createdAt: string;
  /** When a closed account's functions, their history and logs are deleted; null unless closed. */
  dataDeletionDueAt: string | null;
  /** When they were deleted; null until then. */
  dataDeletedAt: string | null;
  /** When an operator turned its databases, buckets, queues and topics off; null while they are on. */
  storageDisabledAt: string | null;
  /** Why, which its members read too. */
  storageDisabledReason: string | null;
  /** The share of its plan's storage its buckets reached together at their last measure: at 100, uploads wait for room; null under 80%. */
  bucketStorageNotice: 80 | 100 | null;
  owners: AccountPerson[];
}

/** One of the account's databases: its size and sessions now, as the server counts them; null when it couldn't be asked. */
export interface AccountDatabase {
  id: string;
  name: string;
  /** Its name on the server, and its user's (ff_ and 24 hexadecimal characters): what a restore of it names. */
  database: string;
  status: 'creating' | 'active' | 'read_only' | 'suspended' | 'deleting';
  sizeBytes: number | null;
  connections: number | null;
  storageLimitMb: number;
  createdAt: string;
}

/** The fields the API gives for each of them. */
export const DATABASE_FIELDS = ['id', 'name', 'database', 'status', 'sizeBytes', 'connections', 'storageLimitMb', 'createdAt'] as const;

/** One of the account's caches: its memory used and connections now, as its server counts them; null when it couldn't be asked. */
export interface AccountCache {
  name: string;
  /** Its name on the server of customers' caches (fc- and 24 hexadecimal characters), which says nothing of whose it is. */
  serverName: string;
  status: 'creating' | 'active' | 'suspended' | 'deleting';
  port: number;
  /** Its memory, the plan's when it was made, in MB. */
  memoryMb: number;
  bytesUsedForCache: number | null;
  currConnections: number | null;
  createdAt: string;
}

/** The fields the API gives for each of them. */
export const CACHE_FIELDS = ['name', 'serverName', 'status', 'port', 'memoryMb', 'bytesUsedForCache', 'currConnections', 'createdAt'] as const;

/** One of the account's buckets: what it held at its last hourly measure, null before the first, and its name in the store. */
export interface AccountBucket {
  name: string;
  /** Its bucket in the store (ff- and 24 hexadecimal characters), which says nothing of whose it is. */
  storeName: string;
  status: 'active' | 'deleting';
  sizeBytes: number | null;
  objects: number | null;
  /** The hour of its last measure. */
  measuredAt: string | null;
  /** Whether its website configuration makes it a site, its files public to read. */
  site: boolean;
  createdAt: string;
}

/** The fields the API gives for each of them. */
export const BUCKET_FIELDS = ['name', 'storeName', 'status', 'sizeBytes', 'objects', 'measuredAt', 'site', 'createdAt'] as const;

/** One of the account's queues: its messages counted now, what they hold, and where its dead letters go. */
export interface AccountQueue {
  name: string;
  fifo: boolean;
  messages: { available: number; inFlight: number; delayed: number };
  sizeBytes: number;
  /** The queue its messages go to after too many receives; null for none. */
  deadLetterQueue: string | null;
  /** The move of its messages that runs now, for a dead-letter queue, back to where they came from or to one queue. */
  move: { to: string | null; moved: number; toMove: number; startedAt: string } | null;
  createdAt: string;
}

/** The fields the API gives for each of them, for their messages, and for a move. */
export const QUEUE_FIELDS = ['name', 'fifo', 'messages', 'sizeBytes', 'deadLetterQueue', 'move', 'createdAt'] as const;
export const QUEUE_MESSAGES_FIELDS = ['available', 'inFlight', 'delayed'] as const;
export const MOVE_FIELDS = ['to', 'moved', 'toMove', 'startedAt'] as const;

/** One subscription to a topic: what gets the topic's messages, by its name or its host, and what waits for an address. */
export interface AccountSubscription {
  protocol: 'sqs' | 'lambda' | 'https';
  endpoint: string;
  confirmed: boolean;
  filtered: boolean;
  deadLetterQueue: string | null;
  /** The messages that wait for its address; null for a queue or a function, which wait for none. */
  waiting: number | null;
  waitingSince: string | null;
  createdAt: string;
}

/** One of the account's topics, with its subscriptions. */
export interface AccountTopic {
  name: string;
  fifo: boolean;
  subscriptions: AccountSubscription[];
  createdAt: string;
}

/** The fields the API gives for each of them. */
export const TOPIC_FIELDS = ['name', 'fifo', 'subscriptions', 'createdAt'] as const;
export const SUBSCRIPTION_FIELDS = ['protocol', 'endpoint', 'confirmed', 'filtered', 'deadLetterQueue', 'waiting', 'waitingSince', 'createdAt'] as const;

/** One of the account's access keys, as its owners see it: never its secret. */
export interface AccountAccessKey {
  id: string;
  /** Its name, as an IAM user's; its ID for a key made before keys had names. */
  name: string;
  /** The buckets, the queues and the topics it names; null for none. Naming nothing at all, it reaches every one, and the mail. */
  buckets: string[] | null;
  queues: string[] | null;
  topics: string[] | null;
  readOnly: boolean;
  /** The functions it names, or "*" for all of them, at a level; null for none. */
  functions: string[] | null;
  functionAccess: 'read' | 'invoke' | 'write' | null;
  createdAt: string;
  lastUsedAt: string | null;
}

/** The fields the API gives for each of them. */
export const ACCESS_KEY_FIELDS = ['id', 'name', 'buckets', 'queues', 'topics', 'readOnly', 'functions', 'functionAccess', 'createdAt', 'lastUsedAt'] as const;

/**
 * What a key reaches, in the console's words: every bucket, queue and topic
 * of the account, and its mail, when it names nothing; else those it names, its
 * read-only theirs, and its functions at their level.
 */
export function keyReach(key: Pick<AccountAccessKey, 'buckets' | 'queues' | 'topics' | 'readOnly' | 'functions' | 'functionAccess'>): string {
  const storage = [key.buckets && `buckets ${key.buckets.join(', ')}`, key.queues && `queues ${key.queues.join(', ')}`, key.topics && `topics ${key.topics.join(', ')}`].filter(Boolean).join('; ');
  const functions = key.functions && `${key.functions.includes('*') ? 'every function' : `functions ${key.functions.join(', ')}`}, to ${key.functionAccess}`;
  if (!storage && !functions) return key.readOnly ? 'Every bucket, queue and topic, and the mail, read-only' : 'Every bucket, queue and topic, and the mail';
  const reach = [storage && (key.readOnly ? `${storage}, read-only` : storage), functions].filter(Boolean).join('; ');
  return reach.charAt(0).toUpperCase() + reach.slice(1);
}

/** What some of the account's things hold together, as its plan counts them, against the plan's room for them. */
export interface StorageUsed {
  bytes: number;
  limitMb: number;
}

export const STORAGE_FIELDS = ['bytes', 'limitMb'] as const;

/** A queue's messages, in a few words: those in flight and delayed when there are some. */
export function queueMessagesLabel(messages: AccountQueue['messages']): string {
  const parts = [`${messages.available.toLocaleString('en-US')} waiting`];
  if (messages.inFlight) parts.push(`${messages.inFlight.toLocaleString('en-US')} in flight`);
  if (messages.delayed) parts.push(`${messages.delayed.toLocaleString('en-US')} delayed`);
  return parts.join(', ');
}

/** A move of a dead-letter queue's messages, in a few words; a dash while none runs. */
export function moveLabel(move: AccountQueue['move'], when: (at: string) => string): string {
  if (!move) return '–';
  const where = move.to ? `to ${move.to}` : 'each to the queue it came from';
  return `${move.moved.toLocaleString('en-US')} of ${move.toMove.toLocaleString('en-US')}, ${where}, since ${when(move.startedAt)}`;
}

const TARGETS = { sqs: 'The queue', lambda: 'The function', https: 'The address' } as const;

/** What a subscription sends to, in words. */
export const subscriptionLabel = ({ protocol, endpoint }: Pick<AccountSubscription, 'protocol' | 'endpoint'>): string => `${TARGETS[protocol]} ${endpoint}`;

/** What waits for a subscription's address, and since when the oldest does; a dash for what waits for nothing. */
export function waitingLabel({ waiting, waitingSince }: Pick<AccountSubscription, 'waiting' | 'waitingSince'>, when: (at: string) => string): string {
  if (waiting === null) return '–';
  return waitingSince ? `${waiting.toLocaleString('en-US')}, the oldest since ${when(waitingSince)}` : 'nothing';
}

/** A topic's subscriptions, counted: those that wait for their address to confirm them apart. */
export function subscriptionsLabel(subscriptions: ReadonlyArray<Pick<AccountSubscription, 'confirmed'>>): string {
  const pending = subscriptions.filter(({ confirmed }) => !confirmed).length;
  const confirmed = `${(subscriptions.length - pending).toLocaleString('en-US')} confirmed`;
  return pending ? `${confirmed}, ${pending.toLocaleString('en-US')} waiting for their address` : confirmed;
}

/** What the page says of the queues' room: what they hold with the calls that don't wait, of the plan's. */
export function queueStorageLabel(storage: StorageUsed): string {
  return `${formatBytes(storage.bytes)} of the plan's ${storage.limitMb.toLocaleString('en-US')} MB, its functions' calls that don't wait among them; past it, sends and those calls are refused`;
}

/** What the page says of its functions' code: the packages they and their versions name, of the plan's. */
export function codeStorageLabel(storage: StorageUsed): string {
  return `${formatBytes(storage.bytes)} of the plan's ${storage.limitMb.toLocaleString('en-US')} MB, the packages its functions and their versions name, each once; past it, new code is refused`;
}

/** What the page says of the account's buckets together against its plan's storage. */
export function bucketStorageLabel(account: Pick<AccountSummary, 'bucketStorageNotice'>): string {
  if (account.bucketStorageNotice === 100) return "Full: they hold all of the plan's storage, and uploads wait for room";
  if (account.bucketStorageNotice === 80) return "80% or more of the plan's storage";
  return "Under 80% of the plan's storage";
}

/** A size as people read it, for what queues hold: bytes, KB under a megabyte, then MB as formatMegabytes says them. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`;
  if (bytes < 1_048_576) return `${(Math.round((bytes / 1024) * 10) / 10).toLocaleString('en-US', { maximumFractionDigits: 1 })} KB`;
  return formatMegabytes(bytes);
}

/** A size in MB of 1,048,576 bytes, to a tenth: "7.3 MB"; "–" when unknown. */
export function formatMegabytes(bytes: number | null): string {
  if (bytes === null) return '–';
  return `${(Math.round((bytes / 1_048_576) * 10) / 10).toLocaleString('en-US', { maximumFractionDigits: 1 })} MB`;
}

/** What the page says of the account's databases, buckets, queues and topics: on, or off since when and why. */
export function storageLabel(account: Pick<AccountSummary, 'storageDisabledAt' | 'storageDisabledReason'>, when: (at: string) => string): string {
  return account.storageDisabledAt ? `Off since ${when(account.storageDisabledAt)}: ${account.storageDisabledReason ?? ''}` : 'On';
}

/** What the account page says of a closed account's data: when it goes, or when it went. Nothing for an account not closed. */
export function dataDeletion(account: Pick<AccountSummary, 'dataDeletionDueAt' | 'dataDeletedAt'>, when: (at: string) => string): string | null {
  if (account.dataDeletedAt) return `Its functions, their history and logs were deleted on ${when(account.dataDeletedAt)}.`;
  if (account.dataDeletionDueAt) return `Its functions, their history and logs will be deleted on ${when(account.dataDeletionDueAt)}; until then its members can read them.`;
  return null;
}

export interface UsageTotals {
  requests: number;
  billedMs: number;
  gbSeconds: string;
  throttled: number;
  platformErrors: number;
  lost: number;
}

/** GET /admin/accounts/:id, and the answer to every change. */
export interface AccountView {
  account: AccountSummary;
  members: Array<AccountPerson & { userId: string; role: 'owner' | 'developer' | 'viewer'; joinedAt: string }>;
  functions: Array<{ id: string; name: string; runtime: string; memory: number; status: string; minInstances: number; lastInvokedAt: string | null }>;
  /** Its databases, by name. */
  databases: AccountDatabase[];
  /** Its caches, by name. */
  caches: AccountCache[];
  /** Its buckets, by name. */
  buckets: AccountBucket[];
  /** Its queues, by name. */
  queues: AccountQueue[];
  /** Its topics, by name. */
  topics: AccountTopic[];
  /** Its access keys, oldest first: neither a function's own key nor a site deploy's. */
  accessKeys: AccountAccessKey[];
  /** Its queues' messages with its functions' calls that don't wait. */
  queueStorage: StorageUsed;
  /** The packages its functions and their versions name. */
  codeStorage: StorageUsed;
  usage: { month: string; totals: UsageTotals };
  /** Each wallet's balance (P-31), with its currency's decimals; none before the account's first credit or debit. */
  balances: Array<{ currency: string; balance: string }>;
  /** The balance in the prices' currency, read as it is now, whether invokes go on, and this month's charges (P-74). */
  credit: AccountCredit;
  statusHistory: Array<{ at: string; action: string; status: AccountStatus; by: string; reason: string | null }>;
}

/** A plan an account can move to: GET /admin/plans. */
export interface PlanOption {
  id: string;
  name: string;
}

/** The owners, to read in a table: "amira@ff.test, sami@ff.test". */
export const ownersOf = (account: Pick<AccountSummary, 'owners'>): string => account.owners.map((owner) => owner.email).join(', ') || '–';

/** Whether the text is an account ID: 12 digits. A page's address may hold anything. */
export const isAccountId = (text: string | undefined): text is string => /^\d{12}$/.test(text ?? '');
