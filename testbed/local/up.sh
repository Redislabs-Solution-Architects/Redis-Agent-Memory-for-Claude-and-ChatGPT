#!/usr/bin/env bash
# One-command local testbed: a KinD cluster running the self-managed Redis Iris suite chart
# (Agent Memory Data Plane, workers, Control Plane, Identity Service, console) on Redis 8, then a
# store, an agent key and a namespace for this bridge, written to <repo>/.env.testbed (mode 600).
#
#   cp testbed/local/env.local.example testbed/local/.env.local   # add the license path
#   testbed/local/up.sh
#   set -a; . ./.env.testbed; set +a; npm run test:e2e:lifecycle
#
# Safe to rerun: the cluster, Secrets, release, store and a still-valid agent key are reused.
# Needs: docker (running), kind, kubectl, helm >= 3.10 (or 4.3+), curl, jq. Network: Docker Hub
# and https://helm.redis.io/ai (or IRIS_CHART_TGZ). See testbed/local/README.md.
set -euo pipefail
# shellcheck source=common.sh source-path=SCRIPTDIR
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

LICENSE_TMP=""
cleanup() {
  [ -z "$LICENSE_TMP" ] || rm -f "$LICENSE_TMP"
  rm -f "$WORK_DIR"/resp.* 2>/dev/null || true
}
trap cleanup EXIT

# ---------------------------------------------------------------------------------------------
preflight() {
  log "Preflight"
  local tool missing=""
  for tool in docker kind kubectl helm curl jq; do
    command -v "$tool" >/dev/null 2>&1 || missing="$missing $tool"
  done
  [ -z "$missing" ] || die "missing tools:$missing (install them and rerun)"
  docker info >/dev/null 2>&1 || die "docker is installed but the daemon is not reachable (start Docker Desktop or dockerd)"

  local hv major minor
  hv="$(helm version --template '{{.Version}}' 2>/dev/null || true)"
  hv="${hv#v}"
  major="${hv%%.*}"
  minor="${hv#*.}"; minor="${minor%%.*}"
  case "$major.$minor" in
    *[!0-9.]*|.) warn "could not read the Helm version ('$hv'); the chart needs Helm 3.10+ or 4.3+" ;;
    *)
      if [ "$major" -lt 3 ] || { [ "$major" -eq 3 ] && [ "$minor" -lt 10 ]; } || { [ "$major" -eq 4 ] && [ "$minor" -lt 3 ]; }; then
        die "Helm $hv is too old: the redis-iris chart needs Helm 3.10+ or 4.3+"
      fi
      ;;
  esac

  if [ -n "${IRIS_LICENSE_FILE:-}" ]; then
    [ -f "$IRIS_LICENSE_FILE" ] || die "IRIS_LICENSE_FILE points at a missing file"
    [ -s "$IRIS_LICENSE_FILE" ] || die "IRIS_LICENSE_FILE is empty"
  elif [ -z "${IRIS_LICENSE:-}" ]; then
    die "no license: set IRIS_LICENSE_FILE (or IRIS_LICENSE) in $ENV_LOCAL; see env.local.example"
  fi
  if [ -n "${DOCKERHUB_USERNAME:-}" ] && [ -z "${DOCKERHUB_TOKEN:-}" ]; then
    die "DOCKERHUB_USERNAME is set without DOCKERHUB_TOKEN"
  fi
  [ -z "${IRIS_CHART_TGZ:-}" ] || [ -f "$IRIS_CHART_TGZ" ] || die "IRIS_CHART_TGZ points at a missing file"
}

# ---------------------------------------------------------------------------------------------
ensure_cluster() {
  mkdir -p "$WORK_DIR"
  chmod 700 "$WORK_DIR"
  if cluster_exists; then
    log "KinD cluster $IRIS_KIND_CLUSTER already exists; reusing it"
  else
    log "Creating KinD cluster $IRIS_KIND_CLUSTER"
    local args=(create cluster --name "$IRIS_KIND_CLUSTER" --config "$TESTBED_DIR/kind-config.yaml"
      --kubeconfig "$KUBECONFIG_FILE" --wait 5m)
    [ -z "${KIND_NODE_IMAGE:-}" ] || args+=(--image "$KIND_NODE_IMAGE")
    kind "${args[@]}" >&2
  fi
  refresh_kubeconfig
  kc get nodes >/dev/null || die "cannot reach the cluster through context $KUBE_CONTEXT"
}

# ---------------------------------------------------------------------------------------------
fetch_chart() {
  CHART_DIR="$WORK_DIR/chart/redis-iris"
  rm -rf "$WORK_DIR/chart"
  mkdir -p "$WORK_DIR/chart"
  if [ -n "${IRIS_CHART_TGZ:-}" ]; then
    log "Unpacking chart package $IRIS_CHART_TGZ"
    tar -xzf "$IRIS_CHART_TGZ" -C "$WORK_DIR/chart"
  else
    log "Pulling redis-iris $IRIS_CHART_VERSION from https://helm.redis.io/ai"
    helm pull redis-iris --repo https://helm.redis.io/ai --version "$IRIS_CHART_VERSION" \
      --untar --untardir "$WORK_DIR/chart" >&2
  fi
  [ -f "$CHART_DIR/Chart.yaml" ] || die "no redis-iris chart found after unpacking"
  log "Chart version: $(sed -n 's/^version: *//p' "$CHART_DIR/Chart.yaml" | head -n 1)"
  # Shipped with the chart since 1.1 (examples/ and scripts/ of the packaged chart).
  [ -f "$CHART_DIR/scripts/quickstart-local.sh" ] \
    || die "this chart has no scripts/quickstart-local.sh (added in redis-iris 1.1); use IRIS_CHART_VERSION >= 1.1.1"
  [ -f "$CHART_DIR/examples/quickstart-local.yaml" ] || die "this chart has no examples/quickstart-local.yaml"
}

# ---------------------------------------------------------------------------------------------
# quickstart_setup: the chart's own idempotent fixture script creates the namespace, the
# issuer-discovery ClusterRoleBinding, cluster-ca, five redis:8 Deployments, the license Secret,
# mem-secrets (with OPENAI_API_KEY when set), and every admin/control token once.
quickstart_setup() {
  local license="${IRIS_LICENSE_FILE:-}"
  if [ -z "${IRIS_LICENSE_FILE:-}" ]; then
    LICENSE_TMP="$(mktemp "$WORK_DIR/license.XXXXXX")"
    chmod 600 "$LICENSE_TMP"
    printf '%s' "$IRIS_LICENSE" >"$LICENSE_TMP"
    license="$LICENSE_TMP"
  fi
  log "Running the chart's scripts/quickstart-local.sh setup (Redis 8, Secrets, tokens)"
  # Its stdout is a plan and a suggested helm command, never a secret; keep stdout clean anyway.
  KUBECONFIG="$KUBECONFIG_FILE" NAMESPACE="$IRIS_NAMESPACE" RELEASE="$IRIS_RELEASE" \
    LICENSE_FILE="$license" OPENAI_API_KEY="${OPENAI_API_KEY:-}" \
    bash "$CHART_DIR/scripts/quickstart-local.sh" setup >&2
  [ -z "$LICENSE_TMP" ] || { rm -f "$LICENSE_TMP"; LICENSE_TMP=""; }
}

# ensure_pull_secret: optional Docker Hub credential, streamed to kubectl (never an argument).
ensure_pull_secret() {
  PULL_ARGS=()
  [ -n "${DOCKERHUB_USERNAME:-}" ] || return 0
  log "Creating the iris-registry Docker Hub pull Secret"
  jq -n --arg ns "$IRIS_NAMESPACE" '{
      apiVersion: "v1", kind: "Secret", type: "kubernetes.io/dockerconfigjson",
      metadata: {name: "iris-registry", namespace: $ns},
      stringData: {".dockerconfigjson": ({auths: {"https://index.docker.io/v1/": {
        auth: ((env.DOCKERHUB_USERNAME + ":" + env.DOCKERHUB_TOKEN) | @base64)}}} | tojson)}
    }' | kc apply -f - >/dev/null
  PULL_ARGS=(--set 'global.imagePullSecrets[0].name=iris-registry')
}

# ---------------------------------------------------------------------------------------------
helm_install() {
  local values=(-f "$CHART_DIR/examples/quickstart-local.yaml")
  if [ -n "${OPENAI_API_KEY:-}" ]; then
    [ -f "$CHART_DIR/examples/quickstart-local-openai.yaml" ] || die "chart has no examples/quickstart-local-openai.yaml"
    values+=(-f "$CHART_DIR/examples/quickstart-local-openai.yaml")
    EMBEDDINGS=openai
  else
    EMBEDDINGS=noop
  fi
  values+=(-f "$TESTBED_DIR/values.yaml")
  [ "$IRIS_MEMORY_ONLY" != 1 ] || values+=(-f "$TESTBED_DIR/values-memory-only.yaml")
  log "helm upgrade --install $IRIS_RELEASE (embeddings: $EMBEDDINGS; first run pulls images, allow several minutes)"
  helm --kubeconfig "$KUBECONFIG_FILE" --kube-context "$KUBE_CONTEXT" upgrade --install "$IRIS_RELEASE" "$CHART_DIR" \
    -n "$IRIS_NAMESPACE" --wait --timeout "$IRIS_HELM_TIMEOUT" "${values[@]}" ${PULL_ARGS[@]+"${PULL_ARGS[@]}"} >&2 \
    || die "helm install failed; inspect with: testbed/local/status.sh (or kubectl --kubeconfig $KUBECONFIG_FILE -n $IRIS_NAMESPACE get pods)"
  local d
  for d in redis-agent-memory redis-agent-memory-worker redis-agent-memory-controlplane iris-identity-service; do
    kn rollout status "deployment/$d" --timeout=5m >&2
  done
  if [ "$IRIS_HELM_TEST" = 1 ]; then
    log "helm test (creates, checks and removes a temporary store)"
    helm --kubeconfig "$KUBECONFIG_FILE" --kube-context "$KUBE_CONTEXT" test "$IRIS_RELEASE" -n "$IRIS_NAMESPACE" --logs >&2 \
      || die "helm test failed; rerun with IRIS_HELM_TEST=0 to skip it, and check testbed/local/status.sh"
  fi
}

# ---------------------------------------------------------------------------------------------
# expose <testbed-service> <chart-service> <service-port> <node-port>: a NodePort Service with the
# chart Service's own selector and target port, published on 127.0.0.1 by kind-config.yaml.
expose() {
  local name="$1" source="$2" port="$3" node_port="$4"
  kn get svc "$source" -o json | jq --arg name "$name" --argjson port "$port" --argjson np "$node_port" '
    (.spec.ports | map(select(.port == $port)) | first) as $p
    | if $p == null then error("service has no port \($port)") else . end
    | {apiVersion: "v1", kind: "Service",
       metadata: {name: $name, labels: {"app.kubernetes.io/managed-by": "iris-testbed"}},
       spec: {type: "NodePort", selector: .spec.selector,
              ports: [{name: "p", protocol: ($p.protocol // "TCP"), port: $p.port,
                       targetPort: ($p.targetPort // $p.port), nodePort: $np}]}}' \
    | kn apply -f - >/dev/null || die "could not expose $source"
}

expose_services() {
  log "Publishing Data Plane, Control Plane, Identity Service, Redis and console on 127.0.0.1"
  expose testbed-memory-dp redis-agent-memory 9000 "$NODE_PORT_DP"
  expose testbed-memory-cp redis-agent-memory-controlplane 9100 "$NODE_PORT_CP"
  expose testbed-identity iris-identity-service 9200 "$NODE_PORT_IDS"
  expose testbed-redis metadata-db 6379 "$NODE_PORT_REDIS"
  if kn get svc iris-ui >/dev/null 2>&1; then
    expose testbed-console iris-ui 8080 "$NODE_PORT_UI"
  fi
}

wait_ready() {
  local url="http://127.0.0.1:$HOST_PORT_DP/health/readiness" i
  log "Waiting for $url"
  for i in $(seq 90); do
    if curl --silent --max-time 3 "$url" 2>/dev/null | jq -e '.status == "ready"' >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  die "the Data Plane did not report ready on 127.0.0.1:$HOST_PORT_DP"
}

# ---------------------------------------------------------------------------------------------
bootstrap() {
  local dp="http://127.0.0.1:$HOST_PORT_DP" cp="http://127.0.0.1:$HOST_PORT_CP" ids="http://127.0.0.1:$HOST_PORT_IDS"
  local admin control store_name store_id key="" ns_id="" ns_label="" body resp
  # Store names carry the embedding mode: a store's vector index is built for one dimension.
  store_name="$TESTBED_STORE_NAME-$EMBEDDINGS"
  admin="$(secret_value iris-memory-admin-token token)"
  control="$(secret_value iris-identity-service-control-token token)"
  [ -n "$admin" ] && [ -n "$control" ] || die "admin or control token Secret is empty"

  log "Ensuring store $store_name (Control Plane, database \"1\")"
  resp="$(api GET "$cp/iris/v1/agent-memory/stores" "$admin")" || die "cannot list stores"
  # TODO(unverified): nextCursor paging is not followed; a fresh testbed holds a handful of stores.
  store_id="$(printf '%s' "$resp" | jq -r --arg n "$store_name" '[.items[]? | select(.name == $n) | .storeId] | first // empty')"
  if [ -z "$store_id" ]; then
    body="$(jq -nc --arg n "$store_name" '{name: $n, database: {databaseId: "1"}}')"
    resp="$(api POST "$cp/iris/v1/agent-memory/stores" "$admin" "$body")" || die "cannot create the store"
    store_id="$(printf '%s' "$resp" | jq -r '.storeId // empty')"
    [ -n "$store_id" ] || die "store creation returned no storeId"
  fi

  # Reuse the previous agent key when it still opens this store; tokens are shown only once.
  if [ "$(env_get "$ENV_OUT" AGENT_MEMORY_STORE_ID)" = "$store_id" ]; then
    key="$(env_get "$ENV_OUT" AGENT_MEMORY_API_KEY)"
    if [ -n "$key" ] && api GET "$dp/iris/data/v1/agent-memory/stores/$store_id/health" "$key" >/dev/null 2>&1; then
      log "Reusing the agent key from .env.testbed"
    else
      key=""
    fi
  fi
  if [ -z "$key" ]; then
    log "Minting a read/write agent key for the store (Identity Service, tenant default)"
    body="$(jq -nc --arg s "$store_id" --arg n "bridge-testbed-$(date -u +%Y%m%dT%H%M%SZ)" '{
      name: $n,
      grants: [{tenant: "default", product: "memory", resourceType: "mem-store", resourceId: $s, actions: ["read", "write"]}]}')"
    resp="$(api POST "$ids/v1/api-keys" "$control" "$body")" || die "cannot mint an agent key"
    key="$(printf '%s' "$resp" | jq -r '.token // empty')"
    [ -n "$key" ] || die "the Identity Service returned no token"
  fi
  # A revoked key stops working within up to 5 minutes; a new one may need a moment to propagate.
  local i
  for i in $(seq 30); do
    api GET "$dp/iris/data/v1/agent-memory/stores/$store_id/health" "$key" >/dev/null 2>&1 && break
    [ "$i" -lt 30 ] || die "the agent key cannot open the store (GET .../stores/<id>/health)"
    sleep 2
  done

  log "Ensuring PERSONAL namespace $TESTBED_NAMESPACE_NAME for owner $TESTBED_OWNER_ID"
  body="$(jq -nc --arg q "$TESTBED_NAMESPACE_NAME" --arg o "$TESTBED_OWNER_ID" '{query: $q, match: "EXACT", limit: 10,
    filter: {ownerId: $o, scope: "PERSONAL", rootsOnly: true, state: "ACTIVE"}}')"
  if resp="$(api POST "$dp/iris/data/v1/agent-memory/stores/$store_id/namespaces/search" "$key" "$body")"; then
    ns_id="$(printf '%s' "$resp" | jq -r --arg q "$TESTBED_NAMESPACE_NAME" '[.items[]? | select(.name == $q and (.parentId // "") == "") | .namespaceId] | first // empty')"
    if [ -z "$ns_id" ]; then
      body="$(jq -nc --arg n "$TESTBED_NAMESPACE_NAME" --arg o "$TESTBED_OWNER_ID" '{name: $n, scope: "PERSONAL", ownerId: $o}')"
      if resp="$(api POST "$dp/iris/data/v1/agent-memory/stores/$store_id/namespaces" "$key" "$body")"; then
        ns_id="$(printf '%s' "$resp" | jq -r '.namespace.namespaceId // empty')"
      fi
    fi
  fi
  if [ -z "$ns_id" ]; then
    warn "namespace API unavailable; writing AGENT_MEMORY_NAMESPACE=$TESTBED_NAMESPACE_NAME instead (the bridge will try to resolve it)"
    ns_label="$TESTBED_NAMESPACE_NAME"
  fi

  write_env "$store_id" "$key" "$ns_id" "$ns_label"
}

write_env() {
  local store_id="$1" key="$2" ns_id="$3" ns_label="$4" tmp
  tmp="$(mktemp "$REPO_ROOT/.env.testbed.XXXXXX")"
  chmod 600 "$tmp"
  {
    echo "# Generated by testbed/local/up.sh on $(date -u +%Y-%m-%dT%H:%M:%SZ). Local testbed only; gitignored."
    echo "# Load with: set -a; . ./.env.testbed; set +a"
    echo "# Cluster kind-$IRIS_KIND_CLUSTER, release $IRIS_RELEASE in namespace $IRIS_NAMESPACE, embeddings $EMBEDDINGS."
    echo "AGENT_MEMORY_BASE_URL=http://127.0.0.1:$HOST_PORT_DP"
    echo "AGENT_MEMORY_STORE_ID=$store_id"
    echo "AGENT_MEMORY_API_KEY=$key"
    echo "AGENT_MEMORY_OWNER_ID=$TESTBED_OWNER_ID"
    if [ -n "$ns_id" ]; then
      echo "AGENT_MEMORY_NAMESPACE_ID=$ns_id"
    else
      echo "AGENT_MEMORY_NAMESPACE=$ns_label"
    fi
    echo "AGENT_MEMORY_AGENT_ID=$TESTBED_AGENT_ID"
    echo "# Redis 8 database behind store database \"1\" (also the suite's metadata and job Redis)."
    echo "# Used only by the optional concept graph (AGENT_MEMORY_GRAPH=on). No password locally."
    echo "AGENT_MEMORY_REDIS_URL=redis://127.0.0.1:$HOST_PORT_REDIS"
    echo "# AGENT_MEMORY_GRAPH=on"
    if [ "$EMBEDDINGS" = noop ]; then
      echo "# Noop embeddings: no long-term extraction from sessions; skip that e2e step."
      echo "RAM_CAPTURE_SKIP_EXTRACTION=1"
    fi
    echo "# Admin endpoints (tokens stay in the cluster: kubectl get secret iris-memory-admin-token ...)"
    echo "# AGENT_MEMORY_CONTROL_PLANE_URL=http://127.0.0.1:$HOST_PORT_CP"
    echo "# IRIS_IDENTITY_URL=http://127.0.0.1:$HOST_PORT_IDS"
    echo "# Iris console (Admin Token mode): http://127.0.0.1:$HOST_PORT_UI"
  } >"$tmp"
  mv -f "$tmp" "$ENV_OUT"
  chmod 600 "$ENV_OUT"
  log "Wrote $ENV_OUT (mode 600; contains the agent key, not printed)"
}

# ---------------------------------------------------------------------------------------------
main() {
  load_env_local
  apply_defaults
  preflight
  ensure_cluster
  fetch_chart
  quickstart_setup
  ensure_pull_secret
  helm_install
  expose_services
  wait_ready
  bootstrap
  cat >&2 <<EOF

Testbed ready: Redis Iris $IRIS_CHART_VERSION on KinD cluster $IRIS_KIND_CLUSTER.
  Data Plane      http://127.0.0.1:$HOST_PORT_DP   (AGENT_MEMORY_BASE_URL)
  Control Plane   http://127.0.0.1:$HOST_PORT_CP   (admin token in Secret iris-memory-admin-token)
  Identity        http://127.0.0.1:$HOST_PORT_IDS   (control token in Secret iris-identity-service-control-token)
  Redis 8         redis://127.0.0.1:$HOST_PORT_REDIS (AGENT_MEMORY_REDIS_URL)
  Console         http://127.0.0.1:$HOST_PORT_UI   (Admin Token mode)

Use it from the repository root:
  set -a; . ./.env.testbed; set +a
  npm run test:e2e:lifecycle      # also test:e2e:sessions, test:e2e:handoff
Status: testbed/local/status.sh    Teardown: testbed/local/down.sh
EOF
}

main "$@"
