# The server of customers' databases (ADR 0008): PostgreSQL 18.7, apart from FF's own, TLS and SCRAM only, with who
# may log in where in pg_hba.conf; and WAL-G 3.0.11, which ships each WAL segment and a nightly base backup, encrypted,
# to a second site, as FF's own server does (deploy/backup). Development runs it from docker-compose.yml's data-db
# (its profile "data"); production runs it on a server of its own (README.md).
#   docker build -t ff-data-db deploy/data-db
FROM postgres:18.7-bookworm
# Debian's fixes published since the image: every package upgraded from Debian's archive at each build, which the
# image scan (hack/ci.sh) checks; PostgreSQL's own packages held at the tag's version.
RUN apt-mark hold "postgresql-$PG_MAJOR" "postgresql-client-$PG_MAJOR" >/dev/null && apt-get update -qq \
 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y -qq && rm -rf /var/lib/apt/lists/*
ARG WALG_VERSION=v3.0.11
ARG WALG_SHA256=011787e163ed62cdd03015ddd520d3aa6bcf1ca8acefebdd8e20f7d82bfcfa54
ADD --checksum=sha256:${WALG_SHA256} https://github.com/wal-g/wal-g/releases/download/${WALG_VERSION}/wal-g-pg-20.04-amd64 /usr/local/bin/wal-g
RUN chmod 0755 /usr/local/bin/wal-g && wal-g --version
# The server's settings and its pg_hba.conf, which its own configuration includes from its first start (initdb/).
COPY postgresql.data.conf postgresql.archive.conf pg_hba.conf /etc/postgresql/
COPY initdb/ /docker-entrypoint-initdb.d/
# The server starts as postgres, never as root, so the entrypoint needs no gosu to drop to it: gosu goes, with the
# advisories of the Go it was built with (the image scan, hack/ci.sh). Numeric, for Kubernetes' runAsNonRoot.
RUN rm /usr/local/bin/gosu
USER 999:999
