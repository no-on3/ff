"""A receiver of webhooks for the suites, on this machine: it keeps each request, and answers what it is told to.

    python3 hack/lib/webhook-receiver.py <port> <requests.jsonl> [<certificate.pem> [<answers>]]

Each request it gets is a line of JSON in the file: its path, its headers, its body, and the status it was answered.
With a certificate, its key in the same file, it speaks TLS; '' for none. The file of answers holds a status a line,
each for one request, the first line first; without one, or once it is empty, every request is answered 204.
"""
import json
import os
import ssl
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

port, requests, certificate, answers = (sys.argv[1:] + ["", ""])[:4]


def next_answer():
    """The first status of the file of answers, taken from it."""
    if not answers or not os.path.exists(answers):
        return 204
    with open(answers) as held:
        first, *rest = held.read().split() or ["204"]
    with open(answers, "w") as held:
        held.write("".join(f"{status}\n" for status in rest))
    return int(first)


class Receiver(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("content-length", 0))).decode()
        status = next_answer()
        request = {"path": self.path, "headers": {name.lower(): value for name, value in self.headers.items()}, "body": body, "status": status}
        with open(requests, "a") as out:
            out.write(json.dumps(request) + "\n")
        self.send_response(status)
        self.send_header("content-length", "0")
        self.end_headers()

    def log_message(self, *args):
        pass


server = HTTPServer(("127.0.0.1", int(port)), Receiver)
if certificate:
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(certificate)
    server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()
