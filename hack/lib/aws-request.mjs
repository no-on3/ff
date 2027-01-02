// SQS's and SNS's requests as a customer's code sends them, each in its protocol and with AWS's signature, with Node.js's
// standard library alone, so that a client costs little: for hack/queues-benchmark.mjs, hack/topics-benchmark.mjs and the order
// test (hack/e2e-order.sh).
import { createHash, createHmac } from 'node:crypto';
import { Agent, request as httpRequest } from 'node:http';
import { Agent as TlsAgent, request as httpsRequest } from 'node:https';

const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/**
 * A client of one endpoint, its connections kept: `ask(operation, input, { signal })` answers the status and the
 * document, whatever they are, a refusal's with its code in `__type` and its words in `message`, and rejects only when
 * there is no answer; `close()` ends its connections. `write(operation, input)` says a request's headers and its body
 * in the service's protocol, `read(text)` its answer's document.
 */
function client({ endpoint, key, secret, region, timeout = 30_000 }, { service, write, read }) {
  const url = new URL(endpoint);
  const secure = url.protocol === 'https:';
  const agent = new (secure ? TlsAgent : Agent)({ keepAlive: true, maxSockets: Infinity });
  const send = secure ? httpsRequest : httpRequest;
  const signingKeys = new Map();
  const signingKey = (day) => {
    if (!signingKeys.has(day)) signingKeys.set(day, hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), service), 'aws4_request'));
    return signingKeys.get(day);
  };

  const ask = (operation, input, { signal } = {}) => {
    const date = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
    const { headers, payload } = write(operation, input);
    const signing = Object.entries({ ...headers, host: url.host, 'x-amz-date': date }).sort(([a], [b]) => (a < b ? -1 : 1));
    const signed = signing.map(([name]) => name).join(';');
    const canonical = `POST\n/\n\n${signing.map(([name, value]) => `${name}:${value}\n`).join('')}\n${signed}\n${sha256(payload)}`;
    const scope = `${date.slice(0, 8)}/${region}/${service}/aws4_request`;
    const signature = hmac(signingKey(date.slice(0, 8)), `AWS4-HMAC-SHA256\n${date}\n${scope}\n${sha256(canonical)}`).toString('hex');
    return new Promise((resolve, reject) => {
      const request = send(url, {
        method: 'POST', agent, timeout, signal,
        headers: {
          ...headers, 'x-amz-date': date, 'content-length': Buffer.byteLength(payload),
          authorization: `AWS4-HMAC-SHA256 Credential=${key}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
        },
      }, (response) => {
        let text = '';
        response.setEncoding('utf8').on('data', (chunk) => (text += chunk)).on('error', reject).on('end', () => resolve({ status: response.statusCode, document: read(text) }));
      });
      request.on('timeout', () => request.destroy(new Error(`no answer in ${timeout / 1000} s`))).on('error', reject).end(payload);
    });
  };
  return { ask, close: () => agent.destroy() };
}

/** A client of an SQS endpoint, in its JSON protocol. */
export const sqsClient = (options) => client(options, {
  service: 'sqs',
  write: (operation, input) => ({ headers: { 'content-type': 'application/x-amz-json-1.0', 'x-amz-target': `AmazonSQS.${operation}` }, payload: JSON.stringify(input) }),
  read: (text) => {
    try {
      return JSON.parse(text || '{}');
    } catch {
      return { message: text.slice(0, 200) };
    }
  },
});

/** A client of an SNS endpoint, in its one protocol: a form in, XML out. */
export const snsClient = (options) => client(options, {
  service: 'sns',
  write: (operation, input) => ({
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams([['Action', operation], ['Version', '2010-03-31'], ...formFields(input)]).toString(),
  }),
  read: (text) => {
    const { ErrorResponse: refusal, ...answer } = fromXml(text);
    // <PublishResponse><PublishResult>…</PublishResult>…</PublishResponse>: what its result holds.
    const result = Object.entries(Object.values(answer)[0] ?? {}).find(([name]) => name.endsWith('Result'))?.[1];
    return refusal ? { __type: refusal.Error?.Code, message: refusal.Error?.Message } : result || { message: text.slice(0, 200) };
  },
});

/** What a form says of a value: a list's items are `<name>.member.1` and on, as SNS writes them, an object's fields `<name>.<field>`. */
export function formFields(value, name = '') {
  const under = (field) => (name ? `${name}.${field}` : field);
  if (Array.isArray(value)) return value.flatMap((item, at) => formFields(item, under(`member.${at + 1}`)));
  if (typeof value === 'object') return Object.entries(value).flatMap(([field, item]) => formFields(item, under(field)));
  return [[name, String(value)]];
}

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
/** An answer's XML as an object: an element with others in it by their names, `<member>`s a list, any other its text. */
export function fromXml(xml) {
  const open = [{ fields: {}, text: '' }];
  for (const [, closes, name, empty, text] of xml.replace(/<\?[^]*?\?>/, '').matchAll(/<(\/?)([\w:]+)[^>]*?(\/?)>|([^<]+)/g)) {
    if (text !== undefined) open.at(-1).text += text;
    else if (!closes && !empty) open.push({ fields: {}, text: '' });
    else {
      const { fields, members, text: said } = empty ? { fields: {}, text: '' } : open.pop();
      const value = members ?? (Object.keys(fields).length > 0 ? fields : said.replace(/&(\w+);/g, (all, entity) => ENTITIES[entity] ?? all));
      const into = open.at(-1);
      if (name === 'member') (into.members ??= []).push(value);
      else into.fields[name] = value;
    }
  }
  return open[0].fields;
}
