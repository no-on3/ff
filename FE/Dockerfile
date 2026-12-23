# The console, as a static build served by Caddy, built from FE/.
#   docker build -t ff-console --build-arg VITE_API_URL=https://api.example --build-arg VITE_OIDC_AUTHORITY=https://login.example/realms/ff FE
# Vite bakes these into the bundle: each environment builds its own image. The build refuses to go without them:
# a production console always logs in. Caddy serves it on :8080 as a numeric non-root user, on a read-only root.
FROM node:24.23.0-alpine3.24 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
ARG VITE_API_URL
ARG VITE_OIDC_AUTHORITY
ARG VITE_OIDC_CLIENT_ID=ff-console
RUN test -n "$VITE_API_URL" && test -n "$VITE_OIDC_AUTHORITY" \
      || { echo "VITE_API_URL and VITE_OIDC_AUTHORITY are required: the production console logs in and calls the API" >&2; exit 1; }
RUN npm run build

# Caddy 2.11.7, built here with Go 1.26.12, golang.org/x/net v0.64.0, go-jose v4.1.6 and klauspost/compress v1.20.2,
# which fix advisories in its release's binary (Go 1.26.8, x/net v0.59.0, go-jose v4.1.5, compress v1.20.1); the
# admin app's image builds it the same way. Without the capability to bind ports below 1024 (XCADDY_SETCAP), which a
# container without any capability may not execute. It listens on 8080.
FROM golang:1.26.12-alpine3.24 AS caddy
RUN go install github.com/caddyserver/xcaddy/cmd/xcaddy@v0.4.7 \
 && XCADDY_SETCAP=0 xcaddy build v2.11.7 --replace golang.org/x/net=golang.org/x/net@v0.64.0 \
      --replace github.com/go-jose/go-jose/v4=github.com/go-jose/go-jose/v4@v4.1.6 \
      --replace github.com/klauspost/compress=github.com/klauspost/compress@v1.20.2 --output /tmp/caddy

FROM alpine:3.24.4
LABEL org.opencontainers.image.title="ff-console" \
      org.opencontainers.image.description="FF's console, a static build served by Caddy"
# Alpine's fixes published since its release: every package upgraded from Alpine's repository at each build, which
# the image scan (hack/ci.sh) checks.
RUN apk upgrade --no-cache
COPY --from=caddy /tmp/caddy /usr/bin/caddy
COPY Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/dist /srv
# Caddy's own files, which it doesn't keep with the admin API off, go to /tmp, which the deployment mounts.
ENV XDG_CONFIG_HOME=/tmp/caddy XDG_DATA_HOME=/tmp/caddy
USER 65532:65532
EXPOSE 8080
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
