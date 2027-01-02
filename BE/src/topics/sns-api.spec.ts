/** L1: SNS's operations, as its model has them: each offered or refused by name, once, and FF's errors among SNS's own. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REFUSED_OPERATIONS, SNS_OPERATIONS, isSnsOperation } from './sns-api';
import { SNS_NAMESPACE, authorizationError, invalidParameter, notFound } from './sns-error';

const model = JSON.parse(readFileSync(join(__dirname, 'sns-api-model/operations.json'), 'utf8')) as {
  namespace: string;
  operations: Array<{ name: string }>;
  errors: Array<{ code: string; status: number; fault: string }>;
};

describe("SNS's operations, as its model has them (L1)", () => {
  it('are the 19 of topics and the 23 FF refuses, each once', () => {
    expect([...SNS_OPERATIONS, ...REFUSED_OPERATIONS.keys()].sort()).toEqual(model.operations.map(({ name }) => name).sort());
    expect([SNS_OPERATIONS.length, REFUSED_OPERATIONS.size, model.operations.length]).toEqual([19, 23, 42]);
  });

  it('tells one of them from any other text a client may send as Action', () => {
    expect(['Publish', 'publish', 'GetSMSAttributes', 'constructor', ''].map(isSnsOperation)).toEqual([true, false, false, false, false]);
  });

  it("answers in SNS's namespace, its errors with the codes, the statuses and the fault its model gives them", () => {
    const given = [invalidParameter('Topic Name'), notFound('Topic does not exist'), authorizationError('no')].map(({ code, status, fault }) => ({ code, status, fault }));

    expect(SNS_NAMESPACE).toBe(model.namespace);
    expect(given.map(({ code }) => model.errors.find((error) => error.code === code))).toEqual(given);
  });
});
