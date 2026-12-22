// The spike's client inside the cluster: a pod beside the function's, which posts a call to a starting pod at its
// address, as the backend would in production, again every 50 ms while the connection is refused. Told what to
// call by POST /call {address, requestId}; GET /result gives what happened, its moments on this machine's clock.
import http from 'node:http';

let result;

function call({ address, port, requestId }) {
  result = { startedAt: Date.now(), refused: 0 };
  const attempt = () => {
    const req = http.request(
      { host: address, port, method: 'POST', path: '/invoke', headers: { 'content-type': 'application/json', 'x-ff-request-id': requestId }, agent: false },
      (res) => {
        result.acceptedAt ??= Date.now();
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => Object.assign(result, { answeredAt: Date.now(), status: res.statusCode, body: body.slice(0, 300) }));
      },
    );
    req.on('socket', (socket) => socket.on('connect', () => (result.acceptedAt ??= Date.now())));
    // A connection a network policy drops is never refused: it is given up on, and said.
    req.setTimeout(15_000, () => req.destroy(Object.assign(new Error('no answer within 15 s'), { code: 'TIMEOUT' })));
    req.on('error', (error) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'EHOSTUNREACH') {
        result.refused++;
        setTimeout(attempt, 50);
      } else {
        Object.assign(result, { answeredAt: Date.now(), error: error.message });
      }
    });
    req.end('{"spike":"early-call"}');
  };
  attempt();
}

http
  .createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/call') {
        call(JSON.parse(body));
        res.end('{}');
      } else if (req.url === '/result') {
        res.end(JSON.stringify(result ?? {}));
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
  })
  .listen(8080);
