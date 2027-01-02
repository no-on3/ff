import { Injectable } from '@nestjs/common';
import { QueryInput, QueryStructure } from '../common/query-protocol';
import { PlanView } from '../plans/plan-limits';
import { SnsOperation } from './sns-api';
import { invalidAction } from './sns-error';

/** Who calls an operation: the account, its plan, and the key the request is signed with. */
export interface SnsCaller {
  accountId: string;
  keyId: string;
  readOnly: boolean;
  plan: PlanView;
}

/** SNS's operations on topics (ADR 0021), the same whichever way a request comes. */
@Injectable()
export class SnsOperations {
  /** An operation's result; undefined for one that answers nothing. */
  run(operation: SnsOperation, _input: QueryInput, _caller: SnsCaller): Promise<QueryStructure | undefined> {
    if (operation === 'ListTopics') return Promise.resolve({ Topics: [] });
    return Promise.reject(invalidAction(`FF's topics don't offer ${operation} yet.`));
  }
}
