# FF's edge proxy: Caddy 2.11.7 with the RFC 2136 DNS module, without a site, on Alpine 3.24.2. Its Caddyfile, the
# hostnames and the certificates come from the deployment (deploy/k8s/platform/edge/Caddyfile, its environment, and
# a volume).
#   docker build -t ff-edge deploy/edge
# The module lets Caddy prove FF's function domain to Let's Encrypt by DNS (DNS-01) through any DNS server that
# takes RFC 2136 updates (BIND, Knot, PowerDNS): the one way to a wildcard certificate, *.<function domain>, which
# every function URL shares. An operator whose DNS is elsewhere builds the edge with that provider's module instead:
# one --with below.
# The builder would give the binary the capability to bind ports below 1024 (XCADDY_SETCAP), which a container
# without any capability may not execute: it is built without, and listens on 8080 and 8443, which the Service maps
# to 80 and 443. It is built with Go 1.26.10, golang.org/x/net v0.62.0, go-jose v4.1.6 and klauspost/compress
# v1.20.2, which fix advisories in Caddy's release (Go 1.26.8, x/net v0.59.0, go-jose v4.1.5, compress v1.20.1), as
# the console's and the admin app's Caddy is.
FROM golang:1.26.10-alpine3.24 AS builder
RUN go install github.com/caddyserver/xcaddy/cmd/xcaddy@v0.4.7 \
 && XCADDY_SETCAP=0 xcaddy build v2.11.7 --with github.com/caddy-dns/rfc2136@v1.0.0 \
      --replace golang.org/x/net=golang.org/x/net@v0.62.0 \
      --replace github.com/go-jose/go-jose/v4=github.com/go-jose/go-jose/v4@v4.1.6 \
      --replace github.com/klauspost/compress=github.com/klauspost/compress@v1.20.2 --output /tmp/caddy

FROM alpine:3.24.4
LABEL org.opencontainers.image.title="ff-edge" \
      org.opencontainers.image.description="FF's edge proxy: Caddy, with automatic TLS"
# Alpine's fixes published since its release: every package upgraded from Alpine's repository at each build, which
# the image scan (hack/ci.sh) checks.
RUN apk upgrade --no-cache
COPY --from=builder /tmp/caddy /usr/bin/caddy
# Its certificates and keys, on the volume the deployment mounts; its own settings, which it doesn't keep, in /tmp.
ENV XDG_DATA_HOME=/data XDG_CONFIG_HOME=/tmp/caddy
USER 65532:65532
EXPOSE 8080 8443
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
