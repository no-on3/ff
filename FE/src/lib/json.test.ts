import { describe, expect, it } from 'vitest';
import { jsonObject, jsonText, policyFrom } from './json';

describe('JSON in a form', () => {
  it('is shown on lines, and read back as it was; nothing is null both ways', () => {
    const policy = { price: [{ numeric: ['>=', 100] }] };
    expect(jsonObject(jsonText(policy))).toEqual(policy);
    expect(jsonText(policy)).toContain('\n  "price"');
    expect([jsonText(null), jsonObject(''), jsonObject(' \n ')]).toEqual(['', null, null]);
  });

  it('is an object alone: anything else, or what is no JSON, is undefined', () => {
    expect(['{', '[1]', '"text"', '3', 'null'].map(jsonObject)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  it("is an access policy when it has a Statement, as AWS's have", () => {
    expect(policyFrom('{"Statement": []}')).toEqual({ Statement: [] });
    expect([policyFrom(''), policyFrom('{"Effect": "Allow"}'), policyFrom('no')]).toEqual([null, undefined, undefined]);
  });
});
