# A reference PostgreSQL for FF's database and Keycloak's, when FF runs its own server: PostgreSQL 15.20 with
# WAL-G 3.0.11, which ships each WAL segment and a nightly base backup, encrypted, to a second site's S3. A managed
# PostgreSQL has its provider's point-in-time recovery instead (deploy/backup/README.md).
#   docker build -t ff-postgres-walg deploy/backup/postgres-walg
FROM postgres:15.20-bookworm
# Debian's fixes published since the image: every package upgraded from Debian's archive at each build, which the
# image scan (hack/ci.sh) checks; PostgreSQL's own packages held at the tag's version.
RUN apt-mark hold "postgresql-$PG_MAJOR" "postgresql-client-$PG_MAJOR" >/dev/null && apt-get update -qq \
 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y -qq && rm -rf /var/lib/apt/lists/*
ARG WALG_VERSION=v3.0.11
ARG WALG_SHA256=011787e163ed62cdd03015ddd520d3aa6bcf1ca8acefebdd8e20f7d82bfcfa54
ADD --checksum=sha256:${WALG_SHA256} https://github.com/wal-g/wal-g/releases/download/${WALG_VERSION}/wal-g-pg-20.04-amd64 /usr/local/bin/wal-g
RUN chmod 0755 /usr/local/bin/wal-g && wal-g --version
# WAL archiving (postgresql.backup.conf), which the server's own configuration includes from its first start;
# a base backup carries that configuration, so a restored server archives too. WAL-G's settings come from the
# environment (walg.env.example).
COPY postgresql.backup.conf /etc/postgresql/postgresql.backup.conf
COPY include-backup.sh /docker-entrypoint-initdb.d/00-include-backup.sh
# The server starts as postgres, never as root, so the entrypoint needs no gosu to drop to it: gosu goes, with the
# advisories of the Go it was built with (the image scan, hack/ci.sh). Numeric, for Kubernetes' runAsNonRoot.
RUN rm /usr/local/bin/gosu
USER 999:999
