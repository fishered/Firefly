#!/usr/bin/env bash
set -euo pipefail

# Builds the release images and checks Server/Admin startup and restart with each JDBC dialect.
# Runs on a disposable Docker host; all names are unique to this invocation.
version="${FIREFLY_VERSION:-1.2.6}"
prefix="firefly-v126-smoke-$$"
network="${prefix}-network"
server="${prefix}-server"
admin="${prefix}-admin"
database="${prefix}-database"

cleanup() {
  status=$?
  if (( status != 0 )); then
    docker logs "$server" 2>&1 || true
    docker logs "$admin" 2>&1 || true
    docker logs "$database" 2>&1 || true
  fi
  docker rm -f "$admin" "$server" "$database" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}
trap cleanup EXIT

wait_for_http() {
  local url="$1"
  for _ in $(seq 1 90); do
    if curl --fail --silent --show-error --max-time 2 "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  echo "Timed out waiting for $url" >&2
  return 1
}

wait_for_database() {
  local dialect="$1"
  for _ in $(seq 1 60); do
    if [[ "$dialect" == postgresql ]]; then
      docker exec "$database" pg_isready -U firefly -d firefly >/dev/null 2>&1 && return 0
    else
      docker exec "$database" mysql -ufirefly -pfirefly -Dfirefly -e 'select 1' >/dev/null 2>&1 && return 0
    fi
    sleep 2
  done
  echo "Timed out waiting for $dialect" >&2
  return 1
}

docker build --build-arg "FIREFLY_VERSION=$version" -t "${prefix}-server:$version" -f Dockerfile .
docker build --build-arg "FIREFLY_VERSION=$version" -t "${prefix}-admin:$version" -f ui/admin/Dockerfile ui/admin
docker network create "$network" >/dev/null

for dialect in postgresql mysql; do
  echo "Checking $dialect container startup and restart"
  if [[ "$dialect" == postgresql ]]; then
    docker run -d --name "$database" --network "$network" --network-alias firefly-db \
      -e POSTGRES_DB=firefly -e POSTGRES_USER=firefly -e POSTGRES_PASSWORD=firefly \
      postgres:16-alpine >/dev/null
    jdbc_url='jdbc:postgresql://firefly-db:5432/firefly'
  else
    docker run -d --name "$database" --network "$network" --network-alias firefly-db \
      -e MYSQL_DATABASE=firefly -e MYSQL_USER=firefly -e MYSQL_PASSWORD=firefly \
      -e MYSQL_ROOT_PASSWORD=firefly-root mysql:8.0.36 >/dev/null
    jdbc_url='jdbc:mysql://firefly-db:3306/firefly?useSSL=false&allowPublicKeyRetrieval=true'
  fi
  wait_for_database "$dialect"

  docker run -d --name "$server" --network "$network" --network-alias firefly-server \
    -p 127.0.0.1:9700:9700 \
    -p 127.0.0.1:9710:9710 \
    -e FIREFLY_CONFIG_PROFILE=pg -e FIREFLY_STORE_TYPE=jdbc \
    -e "FIREFLY_JDBC_URL=$jdbc_url" -e FIREFLY_JDBC_USERNAME=firefly \
    -e FIREFLY_JDBC_PASSWORD=firefly -e "FIREFLY_JDBC_DIALECT=$dialect" \
    -e FIREFLY_JDBC_SCHEMA_MODE=initialize-if-empty \
    -e FIREFLY_SECURITY_JWT_ENABLED=false \
    -e FIREFLY_ADMIN_HTTP_HOST=0.0.0.0 \
    "${prefix}-server:$version" >/dev/null
  docker run -d --name "$admin" --network "$network" \
    -p 127.0.0.1:9720:9720 \
    -e FIREFLY_ADMIN_API=http://firefly-server:9710 \
    "${prefix}-admin:$version" >/dev/null

  wait_for_http http://127.0.0.1:9710/api/health
  wait_for_http http://127.0.0.1:9720/ui/health
  integration_key="$(curl --fail --silent --show-error -X POST \
    http://127.0.0.1:9710/api/integration-key \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["integrationKey"])')"
  FIREFLY_INTEGRATION_KEY="$integration_key" ./gradlew --no-daemon --quiet \
    :examples:netty-executor-basic:run \
    --args="--port=9700 --adminPort=9710 --jobId=smoke-${dialect}-$$"
  unset integration_key
  curl --fail --silent --show-error -X PATCH \
    -H 'Content-Type: application/json' -d '{"enabled":false}' \
    "http://127.0.0.1:9710/api/jobs/smoke-${dialect}-$$" >/dev/null
  if [[ "$dialect" == postgresql ]]; then
    docker exec "$database" psql -U firefly -d firefly -Atqc \
      "select count(*) from information_schema.tables where table_name='firefly_execution_diagnostic_event'" \
      | grep -qx '1'
  else
    docker exec "$database" mysql -ufirefly -pfirefly -Dfirefly -N -e \
      "select count(*) from information_schema.tables where table_schema='firefly' and table_name='firefly_execution_diagnostic_event'" \
      | grep -qx '1'
  fi

  docker restart "$server" "$admin" >/dev/null
  wait_for_http http://127.0.0.1:9710/api/health
  wait_for_http http://127.0.0.1:9720/ui/health
  docker rm -f "$admin" "$server" "$database" >/dev/null
done

echo "PostgreSQL and MySQL container startup/restart checks passed"
