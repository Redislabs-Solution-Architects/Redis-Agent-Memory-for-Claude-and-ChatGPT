# Test platform

Two ways to get a Redis Agent Memory store for live checks and demos. Each one
ends by writing `.env.testbed` (mode 600, gitignored) at the repository root with
`AGENT_MEMORY_BASE_URL`, `AGENT_MEMORY_STORE_ID`, `AGENT_MEMORY_API_KEY`, the
namespace and, where available, `AGENT_MEMORY_REDIS_URL` for the concept graph.

| Path | What it creates | You need | Cost |
| --- | --- | --- | --- |
| [local](local/README.md) | KinD cluster with the Redis Iris suite chart 1.1.2 (`redis-iris` from `https://helm.redis.io/ai`) and `redis:8` | Docker, kind, kubectl, Helm 3.10+, a Redis Iris license; optional OpenAI key for real embeddings | Free |
| [cloud](cloud/README.md) | Redis Cloud Essentials database (free plan by default) via `redisctl`, then an Agent Memory store and key via the `iris` CLI | Redis Cloud API key pair, redisctl 0.14+, `redis-iris` 1.3+ (`pip install redis-iris`), jq | Free plan by default; paid mode asks first; Agent Memory usage is billed |

```sh
npm ci
npm run testbed:local:up        # or: npm run testbed:cloud:up
testbed/with-env.sh npm run test:e2e:sessions
npm run testbed:local:down      # or: npm run testbed:cloud:down
```

`testbed/with-env.sh` exports `.env.testbed` and runs the command, so live tests
and `npm start` use the testbed without touching your own `.env`. The live checks
write test records and may make billed model calls: read
[verification.md](../docs/ai-native-sdlc/verification.md) first.

Limits to keep in mind:

- Neither path has run end to end yet against a real cluster or a real Redis
  Cloud account. The scripts pass `bash -n`, shellcheck and stubbed runs. Each
  README lists the steps that are still unverified.
- Without `OPENAI_API_KEY`, the local install uses noop models: storage and
  recall plumbing work, semantic ranking and extraction do not, and
  `.env.testbed` sets `RAM_CAPTURE_SKIP_EXTRACTION=1`.
- Inputs live in `testbed/local/.env.local` and `testbed/cloud/.env.cloud`.
  Never commit them, the license, or `.env.testbed`.
