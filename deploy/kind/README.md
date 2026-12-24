# Run Redis Iris locally with Kind

[Choose a backend](../README.md) · [Connect the plugins](../README.md#connect-the-plugins)

Use this setup for development, demos and integration tests on one computer.
Kind runs Kubernetes inside Docker. The install uses one node, ephemeral storage
and a passwordless Redis database. Host ports bind to loopback. Keep them private.
**Deleting the cluster deletes all its memories.** For a shared service, follow
the [self-managed deployment guide](https://redis.io/docs/latest/operate/iris/agent-memory/self-managed/deploy/).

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

- Git, Bash, Node.js 20.12+ and npm for the repository commands.
- A running Docker engine, with about 4 CPUs and 8 GiB for Docker Desktop.
- `kind`, `kubectl`, `helm` 3.10+ (or 4.3+), `curl` and `jq`.
- A Redis Iris suite license file, from your Redis account team.
- Optional: an OpenAI API key, for real embeddings and session extraction.
- Optional: a Docker Hub read token, if anonymous pulls hit rate limits.

## 1. Choose a model mode

| Mode | Private input | What works |
| --- | --- | --- |
| Local storage | Iris license only | Sessions, checkpoints, direct writes and filtered queries. The session test skips extraction. Search ordering does not demonstrate semantic relevance. |
| OpenAI | Iris license and `OPENAI_API_KEY` | Adds semantic retrieval and asynchronous fact extraction. Iris sends content to OpenAI for processing and calls may be billed. Use synthetic data for verification. |

The full Iris 1.1.2 preset uses `text-embedding-3-large` (3,072 dimensions)
and GPT-4o for extraction in OpenAI mode. The default store names are
`bridge-memory-noop` and `bridge-memory-openai`. Each store has a fixed vector
dimension. Changing mode selects a different store and does not migrate memories.

## 2. Configure private inputs

From the repository root, prepare the dependencies and create the input file
only if it does not exist.

```sh
npm ci
test -f deploy/kind/.env.local || cp deploy/kind/env.local.example deploy/kind/.env.local
chmod 600 deploy/kind/.env.local
```

Open `deploy/kind/.env.local` in a private editor. Set `IRIS_LICENSE_FILE` to
the absolute path of your license outside the repository. Set `OPENAI_API_KEY`
only for OpenAI mode. You can also inject either setting through your shell's
environment. Exported values take precedence, even when empty. For a local-only
run, leave the file's key blank and run `unset OPENAI_API_KEY` in that shell.

The chart setup puts the provider credential in the Kubernetes Secret
`mem-secrets`. Keep the local input file private. The desktop plugins need
only the generated Agent Memory connection details.

## 3. Deploy and check readiness

```sh
docker info >/dev/null
kind get clusters
```

The default cluster is `iris-ram`. If that name already belongs to another
project, set `IRIS_KIND_CLUSTER` in the input file before running `up`. Check
the ports below too. A new cluster name does not change host ports.

```sh
npm run deploy:kind:up
npm run deploy:kind:status
```

Allow several minutes for image pulls. The script installs the chart, runs
Helm tests, exposes the services and creates the store, key and namespace.
Look for `Deployment ready`, then check **all** status lines. The data plane,
control plane and console should each return HTTP 200, Redis should return
`PONG`, and the generated settings should include a namespace ID. The status
command's exit code checks only the data plane.

| Host endpoint | Service |
| --- | --- |
| `http://127.0.0.1:19000` | Agent Memory Data Plane (`AGENT_MEMORY_BASE_URL`) |
| `http://127.0.0.1:19100` | Control Plane (admin token in Secret `iris-memory-admin-token`) |
| `http://127.0.0.1:19200` | Identity Service (token in `iris-identity-service-control-token`) |
| `redis://127.0.0.1:16379` | Redis behind the store (`AGENT_MEMORY_REDIS_URL`, concept graph) |
| `http://127.0.0.1:18080` | Iris console, Admin Token mode |

## 4. Verify capture, extraction and recall

```sh
deploy/with-env.sh npm run test:e2e:sessions
deploy/with-env.sh npm run test:e2e:recall
deploy/with-env.sh npm run test:e2e:handoff
```

The session test writes four synthetic turns. In OpenAI mode, wait for
`Live extracted fact verified` and zero skipped tests. The test polls for up
to eight minutes and excludes plugin-written messages and automatic checkpoints.
In local storage mode, `.env.deploy` sets `RAM_CAPTURE_SKIP_EXTRACTION=1`.

Now [connect the plugins](../README.md#connect-the-plugins). For a semantic
spot check in OpenAI mode, use a throwaway project with matching scopes.

1. Ask Claude to save a checkpoint with the decision “Checkout calls retry three
   times with exponential backoff.” Save a separate checkpoint under another
   session ID about an unrelated topic, such as shipping.
2. In a fresh local ChatGPT chat, ask it to call Redis `memory_search` with
   “What is the maximum number of attempts allowed when a purchase fails?”
   Ask for the first result and its source without reading project files.
3. Check that the retry decision ranks first. This checks retrieval of a direct
   write. The session test above independently checks extraction.

**Verified on this repository at `0a2fd01`** with the full Iris 1.1.2 chart.
Both model modes passed deployment and packaged handoff checks. In OpenAI mode,
the extraction test passed and a separate paraphrased query retrieved the
extracted retry fact first. The check used packaged clients and the bridge,
without verifying desktop UI hook dispatch.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Installation stalls or Helm times out | Inspect pod readiness and events with the commands below. For image pull limits, see the optional Docker Hub settings in [the input template](env.local.example). |
| A port is busy | Free the port or change both the host mapping in [kind-config.yaml](kind-config.yaml) and its matching `HOST_PORT_*` value in [common.sh](common.sh) before cluster creation. Recreating an existing cluster erases its data. |
| Local API works but the plugin cannot connect | Run the plugin on the same host as Kind. A remote executor's loopback points to itself. Use a plugin build that accepts loopback HTTP. Check for an older project or process setting. |
| Extraction is skipped | Check the selected mode and clear any inherited `RAM_CAPTURE_SKIP_EXTRACTION=1`. Re-run `up` with the provider configured and refresh the client settings. |
| Extraction times out | Check worker readiness, provider access and quota. A healthy API and searchable direct writes alone do not prove worker success. |
| The new store looks empty | Check the store selected by the model mode, then compare both clients' [owner and namespace](../../docs/handoff-workflow.md#scope-compatibility). |

```sh
kubectl --kubeconfig deploy/kind/.work/kubeconfig -n redis-ai get pods
kubectl --kubeconfig deploy/kind/.work/kubeconfig -n redis-ai get events --sort-by=.metadata.creationTimestamp
```

The commands use the default Kubernetes namespace. Replace `redis-ai` if you
changed `IRIS_NAMESPACE`. Re-running `up` reuses the named cluster, release,
matching store and a still-valid agent key. It uses a dedicated kubeconfig.

## Remove the cluster

Confirm the cluster name in your input file and check `kind get clusters` first.
The following command deletes the named cluster without prompting, including
its memories and Kubernetes Secrets. It also removes `.env.deploy` and
`deploy/kind/.work/`.

```sh
npm run deploy:kind:down
```

The private input file, project `.env`, backups and shared settings remain.
[Refresh or restore client settings](../README.md#stop-or-switch-deployments)
before using another store.
