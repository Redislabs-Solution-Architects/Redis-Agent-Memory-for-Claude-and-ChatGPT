# Deploy Redis Agent Memory

One command stands up a Redis Agent Memory store for this bridge, either
self-managed (Redis Iris on Kubernetes) or on Redis Cloud. Use it to run the
bridge for real, and as the target of the live tests when you need one.

Each `up.sh` ends by writing `.env.deploy` (mode 600, gitignored) at the
repository root with `AGENT_MEMORY_BASE_URL`, `AGENT_MEMORY_STORE_ID`,
`AGENT_MEMORY_API_KEY`, the owner and namespace and, where available,
`AGENT_MEMORY_REDIS_URL` for the concept graph.

| Target | What it creates | You need | Cost |
| --- | --- | --- | --- |
| [On-prem, KinD](kind/README.md) | KinD cluster with the Redis Iris suite chart 1.1.2 (`redis-iris` from `https://helm.redis.io/ai`) and `redis:8` | Docker, kind, kubectl, Helm 3.10+, a Redis Iris license; optional OpenAI key for real embeddings | Free |
| [Redis Cloud](cloud/README.md) | Redis Cloud Essentials database (free plan by default) via `redisctl`, then an Agent Memory store and key via the `iris` CLI | Redis Cloud API key pair, redisctl 0.14+, `redis-iris` 1.3+ (`pip install redis-iris`), jq | Free plan by default; paid mode asks first; Agent Memory usage is billed |

```sh
npm ci
npm run deploy:kind:up          # or: npm run deploy:cloud:up
```

## Use it

```sh
npm run deploy:use              # copy .env.deploy into this project's .env
npm run deploy:use -- --share   # also share it with projects that have no .env
```

`deploy/use.sh` replaces only the keys the deployment sets and keeps the rest of
`.env`, after saving the old file as `.env.backup-<time>`. The bridge, the
capture hooks, plugins started from this project and the live e2e tests then
use the deployment. Continue with the [Claude](../docs/quickstart-claude-desktop.md)
or [ChatGPT](../docs/quickstart-chatgpt-desktop.md) quickstart from the step
after "fill in `.env`".

## Test against it

```sh
deploy/with-env.sh npm run test:e2e:sessions    # also test:e2e:lifecycle, test:e2e:handoff
```

`deploy/with-env.sh` exports `.env.deploy` for one command and leaves `.env`
alone, so you can test against a deployment while your everyday memory points
elsewhere. The live checks write test records and may make billed model calls:
read [verification.md](../docs/ai-native-sdlc/verification.md) first.

## Remove it

```sh
npm run deploy:kind:down        # deletes the cluster, its memories and .env.deploy
npm run deploy:cloud:down       # deletes only what deploy:cloud:up created; asks first
```

Neither removes `.env`. Run `deploy/use.sh` again after the next `up.sh`, or
restore a `.env.backup-*` file.

## Limits

- Neither target has run end to end yet against a real cluster or a real Redis
  Cloud account. The scripts pass `bash -n`, shellcheck and stubbed runs. Each
  README lists the steps that are still unverified.
- The KinD target is a single-node install for one machine: no persistence, no
  Redis password, endpoints on 127.0.0.1 only. For a shared cluster, use the same
  chart with the redis.io self-managed guide.
- Without `OPENAI_API_KEY`, the KinD install uses noop models: storage and recall
  plumbing work, semantic ranking and extraction do not, and `.env.deploy` sets
  `RAM_CAPTURE_SKIP_EXTRACTION=1`.
- Inputs live in `deploy/kind/.env.local` and `deploy/cloud/.env.cloud`. Never
  commit them, the license, `.env.deploy` or `.env`.
