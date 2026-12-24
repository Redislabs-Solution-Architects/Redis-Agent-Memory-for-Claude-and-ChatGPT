# On-prem deployment: Redis Iris on KinD

One command starts self-managed Redis Agent Memory (the Redis Iris suite) on a local KinD
cluster and writes `.env.deploy` at the repository root. Use it to run the bridge on your own
machine with no cloud account (`deploy/use.sh`), or as the target of the live e2e tests
(`deploy/with-env.sh`). It is a single-node, laptop-sized install: its Redis has no persistence
and no password, its endpoints listen only on 127.0.0.1, and `down.sh` deletes every memory with
the cluster. For a shared or production cluster, start from the same chart and the redis.io
self-managed install guide instead.

## What it installs

- The `redis-iris` suite Helm chart, version 1.1.2 by default, from `https://helm.redis.io/ai`.
  It includes the Agent Memory Data Plane, worker and Control Plane, plus the Identity Service
  and the console. Playbooks, Lens, Context Gateway and Intent Router are also installed unless
  you set `IRIS_MEMORY_ONLY=1`.
- Five `redis:8` Deployments, created by the chart's own `scripts/quickstart-local.sh`. Redis 8
  includes JSON and the Query Engine. Store database `"1"` is `metadata-db`.
- The chart's `examples/quickstart-local.yaml` preset: Admin Token mode, one replica, noop
  models. When `OPENAI_API_KEY` is set, `examples/quickstart-local-openai.yaml` is layered on top,
  then `values.yaml` from this directory.
- A store, a read/write agent key and a PERSONAL namespace for the bridge.

## Prerequisites

- Docker, with about 4 CPUs and 8 GiB for Docker Desktop.
- `kind`, `kubectl`, `helm` 3.10+ (or 4.3+), `curl` and `jq`.
- A Redis Iris suite license file, from your Redis account team.
- Optional: an OpenAI API key, for real embeddings and session extraction.
- Optional: a Docker Hub read token, if anonymous pulls hit rate limits.

## Use

```sh
cp deploy/kind/env.local.example deploy/kind/.env.local
chmod 600 deploy/kind/.env.local            # then set IRIS_LICENSE_FILE (and OPENAI_API_KEY)
deploy/kind/up.sh                           # about 5-15 minutes on the first run
deploy/use.sh                               # everyday use: point this checkout's .env at it
deploy/with-env.sh npm run test:e2e:lifecycle   # or run a live check against it
deploy/kind/status.sh                       # pods and endpoints, no secret values
deploy/kind/down.sh                         # deletes the cluster, .env.deploy and .work/
```

| Host endpoint | Service |
| --- | --- |
| `http://127.0.0.1:19000` | Agent Memory Data Plane (`AGENT_MEMORY_BASE_URL`) |
| `http://127.0.0.1:19100` | Control Plane (admin token in Secret `iris-memory-admin-token`) |
| `http://127.0.0.1:19200` | Identity Service (token in `iris-identity-service-control-token`) |
| `redis://127.0.0.1:16379` | Redis behind the store (`AGENT_MEMORY_REDIS_URL`, concept graph) |
| `http://127.0.0.1:18080` | Iris console, Admin Token mode |

`up.sh` can be rerun safely. It reuses the cluster, the Secrets, the release, the store, and the
agent key if that key still opens the store. The kubeconfig is kept in `.work/` and
`~/.kube/config` is left alone. To reach the cluster with kubectl:
`kubectl --kubeconfig deploy/kind/.work/kubeconfig -n redis-ai get pods`.

## Limits

- Without `OPENAI_API_KEY`, embeddings are noop. Session writes, direct memory writes and store
  health work, but semantic ranking is meaningless and sessions produce no long-term memories.
  `.env.deploy` then sets `RAM_CAPTURE_SKIP_EXTRACTION=1`.
- The store name includes the embedding mode (`bridge-memory-noop` or `bridge-memory-openai`),
  because a store's vector index has a fixed dimension. Switching modes creates another store.
- Session delivery, extraction and model use are separate claims. A passing run on this deployment
  shows only the layers it exercised.
- If a host port is taken, edit `kind-config.yaml` and the `HOST_PORT_*` constants in
  `common.sh`, then recreate the cluster.
