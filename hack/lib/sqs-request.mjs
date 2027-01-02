// SQS's requests as a customer's code sends them, AWS's JSON protocol and its signature, with Node.js's standard
// library alone, so that a client costs little: for hack/queues-benchmark.mjs and the order test (hack/e2e-order.sh).
import { createHash, createHmac } from 'node:crypto';
import { Agent, request as httpRequest } from 'node:http';
import { Agent as TlsAgent, request as httpsRequest } from 'node:https';

const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/**
 * A client of one SQS endpoint, its connections kept: `ask(operation, input, { signal })` answers the status and the
 * document, whatever they are, and rejects only when there is no answer; `close()` ends its connections.
 */
export function sqsClient({ endpoint, key, secret, region, timeout = 30_000 }) {
  const url = new URL(endpoint);
  const secure = url.protocol === 'https:';
  const agent = new (secure ? TlsAgent : Agent)({ keepAlive: true, maxSockets: Infinity });
  const send = secure ? httpsRequest : httpRequest;
  const signingKeys = new Map();
  const signingKey = (day) => {
    if (!signingKeys.has(day)) signingKeys.set(day, hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), 'sqs'), 'aws4_request'));
    return signingKeys.get(day);
  };

  const ask = (operation, input, { signal } = {}) => {
    const payload = JSON.stringify(input);
    const date = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
    const target = `AmazonSQS.${operation}`;
    const signed = 'content-type;host;x-amz-date;x-amz-target';
    const canonical = `POST\n/\n\ncontent-type:application/x-amz-json-1.0\nhost:${url.host}\nx-amz-date:${date}\nx-amz-target:${target}\n\n${signed}\n${sha256(payload)}`;
    const scope = `${date.slice(0, 8)}/${region}/sqs/aws4_request`;
    const signature = hmac(signingKey(date.slice(0, 8)), `AWS4-HMAC-SHA256\n${date}\n${scope}\n${sha256(canonical)}`).toString('hex');
    return new Promise((resolve, reject) => {
      const request = send(url, {
        method: 'POST', agent, timeout, signal,
        headers: {
          'content-type': 'application/x-amz-json-1.0', 'x-amz-date': date, 'x-amz-target': target, 'content-length': Buffer.byteLength(payload),
          authorization: `AWS4-HMAC-SHA256 Credential=${key}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
        },
      }, (response) => {
        let text = '';
        response.setEncoding('utf8').on('data', (chunk) => (text += chunk)).on('error', reject).on('end', () => {
          let document;
          try {
            document = JSON.parse(text || '{}');
          } catch {
            document = { message: text.slice(0, 200) };
          }
          resolve({ status: response.statusCode, document });
        });
      });
      request.on('timeout', () => request.destroy(new Error(`no answer in ${timeout / 1000} s`))).on('error', reject).end(payload);
    });
  };
  return { ask, close: () => agent.destroy() };
}
