# Set up the Redis Agent Memory backend

[Back to the project](../README.md) · [Local Kind deployment](kind/README.md) · [Redis Cloud deployment](cloud/README.md)

Claude and ChatGPT can use the same memory store. Provision it once, then connect
each client to the Agent Memory API. If you have a service URL, store ID and agent
key from your administrator, [skip provisioning](#connect-the-plugins).

## Choose where to run it

| Target | What you need | What to expect |
| --- | --- | --- |
| [Local Kubernetes with Kind](kind/README.md) | Docker, Kind, kubectl, Helm, curl, jq and an Iris suite license | A disposable single-node cluster. Choose storage only or enable OpenAI for extraction and semantic ranking. Model calls can incur charges. |
| [Redis Cloud](cloud/README.md) | Cloud account and user API keys, redisctl, jq and the Iris CLI for automated store creation | Create or reuse a database, then provision a store. Check database and Agent Memory charges separately. The scripts have only been tested with stubs. |
| [Shared self-managed Kubernetes](https://redis.io/docs/latest/operate/iris/agent-memory/self-managed/deploy/) | An operator-managed Iris installation | Plan durable storage, backups, TLS and access control. Give clients a reachable HTTPS endpoint and scoped agent keys. |

For either repository deployment, use a checkout containing `deploy/`, Bash,
Node.js 20.12+ and npm. Run commands from the **repository root**. Use a separate
checkout per deployment if you need both at once. Both targets write the same
`.env.deploy`, and either teardown can remove it.

```sh
git clone https://github.com/Redislabs-Solution-Architects/Redis-Agent-Memory-for-Claude-and-ChatGPT.git
cd Redis-Agent-Memory-for-Claude-and-ChatGPT
npm ci
```

Follow the target guide above to configure private inputs and run its `up` command.
Return here once the script writes `.env.deploy`.

## How the pieces fit together

```mermaid
flowchart LR
  C[Claude] --> B[Local bridge and capture hooks]
  G[ChatGPT / Codex] --> B
  B -->|Agent key and store ID| A[Agent Memory data plane]
  A -->|Session events and memories| R[(Redis)]
  W[Background worker] -->|Read sessions and write extracted facts| R
  W -->|Extraction| M[Configured model provider]
  A -->|Embeddings| M
```

On Kind, the setup script calls the control plane to create the store and the
identity service to issue an agent key. The plugins use the **data plane**.
The worker can extract facts after a session write has already succeeded.
Direct writes and checkpoints can appear in search before extraction finishes.

## Connect the plugins

Open `.env.deploy` in a private editor. It contains credentials. Never paste the
file into chat, a pull request or a terminal transcript.

| Plugin setting | Source | Local example or purpose |
| --- | --- | --- |
| Service URL | `AGENT_MEMORY_BASE_URL` | `http://127.0.0.1:19000` on Kind. Use HTTPS beyond loopback. |
| Store ID | `AGENT_MEMORY_STORE_ID` | Identifies the memory store inside the service. |
| API key | `AGENT_MEMORY_API_KEY` | Agent credential for this store. Keep admin, provider and Cloud provisioning keys out of plugin settings. |

- **[Claude](../docs/quickstart-claude-desktop.md)** — install the plugin and enter
  the three values in the local setup form.
- **[ChatGPT / Codex](../docs/quickstart-chatgpt-desktop.md)** — install the plugin
  and put the three values in your working project's private `.env`. Check that
  project's ignore rules before saving.
- **This source checkout** — run `npm run deploy:use` to merge the generated values
  into the checkout's `.env`. It backs up an existing file as `.env.backup-<time>`
  and preserves unrelated keys. Add `-- --share` to also save shared settings for
  other projects. This can affect other worktrees and will refuse to replace
  conflicting shared settings.

Restart the local client after changing settings. Review and approve the checkout,
URL and store ID in the plugin setup workflow before enabling automatic capture.
Keep the URL, store ID and key together in one [connection profile](../docs/automatic-saving-operations.md).
A partial project file cannot redirect a key from shared settings.
Check for stale owner or namespace settings when switching stores. For shared
recall, match the effective [owner and namespace](../docs/handoff-workflow.md#scope-compatibility)
across both clients. These filters organize records. Service permissions control access.

The optional graph uses `AGENT_MEMORY_REDIS_URL` for direct Redis access. Leave
it out of the three connection fields above.

## Verify the backend before testing desktop hooks

Run these against a disposable store. The wrapper loads `.env.deploy` for one
command without changing `.env`. Tests write synthetic records and can incur
model or service charges.

| Command | Evidence |
| --- | --- |
| `deploy/with-env.sh npm run test:e2e:sessions` | Ordered turns, compatibility writes and checkpoint recovery. Look for the separate asynchronous extraction result. |
| `deploy/with-env.sh npm run test:e2e:recall` | Import, date windows, pinned topics and supersession. This test does not measure ranking quality. |
| `deploy/with-env.sh npm run test:e2e:lifecycle` | Packaged hooks deliver scoped observations. |
| `deploy/with-env.sh npm run test:e2e:handoff` | The packaged ChatGPT client retrieves a checkpoint written by the packaged Claude client. |

Then [test the installed clients](../docs/memory-diagnostics.md). A passing
command-line test cannot confirm that a desktop app dispatched its hooks.

## Stop or switch deployments

Follow the teardown instructions for [Kind](kind/README.md#remove-the-cluster)
or [Cloud](cloud/README.md#what-downsh-does). Teardown leaves project and shared
settings in place. Restore the previous project file from its private backup or
remove the obsolete settings, including any shared copy. After creating another
store, refresh the connection in both clients.
