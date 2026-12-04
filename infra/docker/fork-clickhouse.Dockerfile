# fork: upstream's ClickHouse image for one release, plus the fork's small-host
# server policy. Built by `.github/workflows/fork-clickhouse-image.yml`, which
# first builds `BASE` from upstream's `infra/selfhost/clickhouse.Dockerfile` at
# the release tag, so the users, entrypoint and server version are exactly that
# release's. Build context: this repository's root.
#
# Local build:
#   docker build -f <upstream>/infra/selfhost/clickhouse.Dockerfile -t oa-ch-base <upstream>
#   docker build -f infra/docker/fork-clickhouse.Dockerfile --build-arg BASE=oa-ch-base .
ARG BASE
FROM ${BASE}

# `zz-` so it merges after upstream's `openanalytics.xml`; the two set
# different elements, but the order is then never the question.
COPY infra/selfhost/clickhouse/config.d/fork-small-host.xml \
     /etc/clickhouse-server/config.d/zz-fork-small-host.xml
