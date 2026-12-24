# Redis Cloud deployment

[Choose a backend](../README.md) · [Connect the plugins](../README.md#connect-the-plugins)

**The Cloud scripts have only been tested with stubs.** See the
[remaining live checks](#not-yet-verified-against-a-live-account) before provisioning.
If you already have an Agent Memory service URL, store ID and agent key,
[connect directly](../README.md#connect-the-plugins) and skip resource creation.

## Cost

Creating Redis Cloud resources can cost money. Read this before you run `up.sh`.

- `CLOUD_DB_MODE=free` (default) uses the account's one free Essentials database.
  It costs nothing, but an account can hold only one, and Redis Cloud picks its
  region and Redis version.
- `CLOUD_DB_MODE=paid` creates a paid Essentials subscription, billed to the
  payment method you name, every month until `down.sh` deletes it. `up.sh` prints
  the plan and its price and asks before it creates anything (`--yes` skips the
  question).
- `CLOUD_DB_MODE=existing` creates no database.
- Agent Memory is billed by usage on Redis Cloud, separately from the database.
  The live e2e tests write sessions and memories, and extraction makes model
  calls. Check your account's Iris pricing before running them repeatedly.

## Requirements

- A Redis Cloud account with the API enabled and an API key pair (Access
  Management, API Keys): the account key and a user key whose user can create
  databases and manage Iris.
- [redisctl](https://github.com/redis/redisctl) 0.14.0 or later:
  `brew install redis/homebrew-tap/redisctl`, `cargo install redisctl`, or a
  release binary.
- The `iris` CLI from [redis-iris](https://pypi.org/project/redis-iris/) 1.3.0 or
  later: `pip install 'redis-iris>=1.3.0'`. Not needed with `CLOUD_STORE_MODE=manual`.
- `jq`, bash, and Node 20.12+ with `npm ci` done (for the namespace step only).

## Provision and connect

Run these commands from the repository root.

```sh
npm ci
test -f deploy/cloud/.env.cloud || cp deploy/cloud/env.cloud.example deploy/cloud/.env.cloud
chmod 600 deploy/cloud/.env.cloud
```

Edit `deploy/cloud/.env.cloud` privately. Supply `REDIS_CLOUD_API_KEY` and
`REDIS_CLOUD_API_SECRET` and choose `CLOUD_DB_MODE` before provisioning.
For an existing database, set `CLOUD_SUBSCRIPTION_ID` and `CLOUD_DATABASE_ID`.
See [the input template](env.cloud.example) for paid plans and manual stores.

```sh
npm run deploy:cloud:up
```

Keep `deploy/cloud/.state.json` for retries and cleanup. Use the generated
`.env.deploy` to [connect the plugins and run live checks](../README.md#connect-the-plugins).
Keep the Cloud management credentials separate from the store's agent key.

## What up.sh does

1. Database (`redisctl`):
   - free: `redisctl cloud workflow quick-database --name <DEPLOY_NAME>` creates or
     reuses subscription `redisctl-<DEPLOY_NAME>` on the free plan and its database.
   - paid: `redisctl cloud fixed-subscription create --plan-id ... --payment-method-id ... --wait`,
     then `redisctl cloud fixed-database create <sub> --data '{"name":...,"redisVersion":...}' --wait`.
     The version is the newest non-preview one from
     `redisctl cloud fixed-subscription redis-versions`, capped at `CLOUD_REDIS_VERSION_MAX`.
   - The connection string comes from `redisctl cloud workflow database-credentials`
     (or quick-database) into a private temporary file, never stdout.
2. Store and key (`iris`): waits until `iris agent-memory databases list` reports the
   database ready and eligible, then runs
   `iris agent-memory service create --name <DEPLOY_NAME> --database-id <id> --write-env <tmp> --expires <AGENT_KEY_EXPIRES>`,
   which creates the store and mints its agent key. A re-run mints a new key
   with `iris agent-memory service key`. `CLOUD_STORE_MODE=manual` takes the
   store ID, endpoint and key you created in the console instead.
3. Health: `iris agent-memory health` with the new key.
4. Namespace: `namespace.mjs ensure` creates the owner's personal namespace the
   same way `src/namespace-resolver.ts` does, using the SDK in `node_modules`.
5. Writes `.env.deploy` (mode 0600): `AGENT_MEMORY_BASE_URL`, `AGENT_MEMORY_STORE_ID`,
   `AGENT_MEMORY_API_KEY`, `AGENT_MEMORY_OWNER_ID`, `AGENT_MEMORY_NAMESPACE_ID`,
   `AGENT_MEMORY_NAMESPACE`, `AGENT_MEMORY_AGENT_ID`, and `AGENT_MEMORY_REDIS_URL`
   (the store's database, for the optional concept graph; enable it with
   `AGENT_MEMORY_GRAPH=on`).

Every created resource ID goes into `deploy/cloud/.state.json` (gitignored, 0600)
as soon as it exists. `up.sh` is safe to re-run: it reuses what the state file lists.

## What down.sh does

Run `npm run deploy:cloud:down` only when you want to delete the recorded
resources. Review the proposed deletions before confirming.

It deletes, in order, only what the state file marks as created by `up.sh`: the
namespace (only when the store was not created by `up.sh`; it is archived if it
holds memories), the store with all its data (`iris agent-memory service delete`),
the agent keys (`iris identity keys revoke`, since deleting a store keeps its keys),
the database (`redisctl cloud fixed-database delete <sub>:<db> --force --wait`) and
the subscription (`redisctl cloud fixed-subscription delete <sub> --force --wait`).
It then removes `.env.deploy` (`--keep-env` keeps it) and the state file. It asks
you to type the deployment name unless you pass `--yes`. If a step fails, the state
file keeps what is left; fix the error and run it again.

## Troubleshooting

- quick-database exit code 7 means the account already uses its free database,
  or holds a paid `redisctl-<name>` subscription. Use `CLOUD_DB_MODE=existing` with
  that database, or `paid`.
- `database ... cannot hold a store; unmet: ...`: Agent Memory needs an active
  Essentials or Pro database on Redis 7.2 to 8.8 with a public endpoint, the
  default user enabled with a password, and vector search. Redis Flex,
  PrivateLink and Active-Active databases are not supported.
- `forbidden` (403) from iris: the user key's user cannot manage Iris. Use a user
  key for a user whose role can.

## Not yet verified against a live account

These scripts were checked with `bash -n`, shellcheck and stubbed `redisctl` and
`iris` binaries, not against Redis Cloud.

- TODO: that the `databaseId` reported by `iris agent-memory databases list` equals
  the Redis Cloud database ID returned by redisctl. `up.sh` fails with a clear
  message after 300 seconds if it does not.
- TODO: that the free plan's database meets the Agent Memory requirements (the
  console offers the free database for a store, so this is expected).
- TODO: the JSON shapes of `redisctl ... -o json` for `fixed-subscription list`,
  `list-plans`, `redis-versions` and `--wait` task output. They were read from the
  redisctl 0.14.0 and redis-cloud 0.11.0 sources, not observed live.
