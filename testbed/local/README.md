# Local testbed: Redis Iris on KinD

One command starts self-managed Redis Agent Memory on a local KinD cluster and writes
`.env.testbed` at the repository root. The bridge and its live e2e tests can use that file. The
testbed is for evaluation only. Its Redis has no persistence and no password, and its endpoints
listen only on 127.0.0.1.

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
cp testbed/local/env.local.example testbed/local/.env.local
chmod 600 testbed/local/.env.local            # then set IRIS_LICENSE_FILE (and OPENAI_API_KEY)
testbed/local/up.sh                           # about 5-15 minutes on the first run
set -a; . ./.env.testbed; set +a
npm run test:e2e:lifecycle                    # or test:e2e:sessions, test:e2e:handoff
testbed/local/status.sh                       # pods and endpoints, no secret values
testbed/local/down.sh                         # deletes the cluster, .env.testbed and .work/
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
`kubectl --kubeconfig testbed/local/.work/kubeconfig -n redis-ai get pods`.

## Limits

- Without `OPENAI_API_KEY`, embeddings are noop. Session writes, direct memory writes and store
  health work, but semantic ranking is meaningless and sessions produce no long-term memories.
  `.env.testbed` then sets `RAM_CAPTURE_SKIP_EXTRACTION=1`.
- The store name includes the embedding mode (`bridge-testbed-noop` or `bridge-testbed-openai`),
  because a store's vector index has a fixed dimension. Switching modes creates another store.
- Session delivery, extraction and model use are separate claims. A passing run on this testbed
  shows only the layers it exercised.
- If a host port is taken, edit `kind-config.yaml` and the `HOST_PORT_*` constants in
  `common.sh`, then recreate the cluster.
