#!/usr/bin/env bash
set -uo pipefail

REPO_ROOT="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
FAILURES=0

pass() {
  echo "[PASS] $1"
}

fail() {
  echo "[FAIL] $1"
  if [ "${2:-}" != "" ]; then
    echo "       ${2}"
  fi
  FAILURES=$((FAILURES + 1))
}

json_version() {
  bun -e 'const file = process.argv[1]; const pkg = JSON.parse(await Bun.file(file).text()); console.log(pkg.version);' "$1"
}

json_script() {
  bun -e 'const file = process.argv[1]; const script = process.argv[2]; const pkg = JSON.parse(await Bun.file(file).text()); console.log(pkg.scripts?.[script] ?? "");' "$1" "$2"
}

check_package_version() {
  local relative_path="$1"
  local absolute_path="$REPO_ROOT/$relative_path"
  local expected_version="$2"

  if [ ! -f "$absolute_path" ]; then
    fail "$relative_path exists" "missing file: $relative_path"
    return
  fi

  local actual_version
  actual_version="$(json_version "$absolute_path")"
  if [ "$actual_version" = "$expected_version" ]; then
    pass "$relative_path version: $actual_version"
  else
    fail "$relative_path version matches root package.json" "expected $expected_version, got $actual_version"
  fi
}

check_env_migrations_dir() {
  local env_name="$1"
  local expected_dir="drizzle/migrations"
  local actual_dir

  actual_dir="$(
    bun -e '
      const file = process.argv[1];
      const envName = process.argv[2];
      const text = await Bun.file(file).text();
      const header = `[[env.${envName}.d1_databases]]`;
      const start = text.indexOf(header);
      const rest = start === -1 ? "" : text.slice(start + header.length);
      const next = rest.search(/\n\[\[|\n\[env\./);
      const block = next === -1 ? rest : rest.slice(0, next);
      const dir = block.match(/^\s*migrations_dir\s*=\s*"([^"]+)"/m)?.[1] ?? "";
      console.log(dir);
    ' "$WRANGLER_FILE" "$env_name"
  )"

  if [ "$actual_dir" = "$expected_dir" ]; then
    pass "wrangler.toml env.$env_name D1 migrations_dir: $actual_dir"
  else
    fail "wrangler.toml env.$env_name D1 migrations_dir" "expected $expected_dir, got ${actual_dir:-<missing>}"
  fi
}

wrangler_env_database_id() {
  bun -e '
    const file = process.argv[1];
    const envName = process.argv[2];
    const text = await Bun.file(file).text();
    const header = `[[env.${envName}.d1_databases]]`;
    const start = text.indexOf(header);
    const rest = start === -1 ? "" : text.slice(start + header.length);
    const next = rest.search(/\n\[\[|\n\[env\./);
    const block = next === -1 ? rest : rest.slice(0, next);
    const id = block.match(/^\s*database_id\s*=\s*"([^"]+)"/m)?.[1] ?? "";
    console.log(id);
  ' "$WRANGLER_FILE" "$1"
}

workflow_database_id_default() {
  bun -e '
    const file = process.argv[1];
    const varName = process.argv[2];
    const text = await Bun.file(file).text();
    const line = text.match(new RegExp(`^\\s*${varName}:\\s*(.+)$`, "m"))?.[1] ?? "";
    const withDefault = line.match(/\|\|\s*'"'"'([^'"'"']+)'"'"'/) ?? line.match(/\|\|\s*"([^"]+)"/);
    const literal = line.match(/^'"'"'?"?([A-Za-z0-9-]+)"?'"'"'?$/);
    console.log(withDefault?.[1] ?? literal?.[1] ?? "");
  ' "$1" "$2"
}

check_env_database_id_parity() {
  local env_name="$1"
  local workflow_rel="$2"
  local var_name="$3"
  local workflow_file="$REPO_ROOT/$workflow_rel"
  local wrangler_id
  local workflow_id

  if [ ! -f "$workflow_file" ]; then
    fail "$workflow_rel exists" "missing file: $workflow_rel"
    return
  fi

  wrangler_id="$(wrangler_env_database_id "$env_name")"
  workflow_id="$(workflow_database_id_default "$workflow_file" "$var_name")"

  if [ -z "$workflow_id" ]; then
    fail "$workflow_rel documents $var_name default" "expected env $var_name: \${{ vars.$var_name || '<database_id>' }} with a documented default"
    return
  fi

  if [ -n "$wrangler_id" ] && [ "$workflow_id" = "$wrangler_id" ]; then
    pass "$workflow_rel $var_name default matches wrangler.toml env.$env_name database_id: $workflow_id"
  else
    fail "$workflow_rel $var_name default matches wrangler.toml env.$env_name database_id" "workflow default ${workflow_id}, wrangler.toml ${wrangler_id:-<missing>}"
  fi
}

check_env_do_migrations() {
  local env_name="$1"
  local report
  local classes
  local missing

  report="$(
    bun -e '
      const file = process.argv[1];
      const envName = process.argv[2];
      const text = await Bun.file(file).text();
      let section = "";
      const classes = [];
      const migrated = new Set();
      let hasMigrationsBlock = false;
      for (const line of text.split("\n")) {
        const header = line.match(/^\s*(\[\[?[^\]]+\]\]?)\s*$/);
        if (header) { section = header[1]; continue; }
        if (section === `[[env.${envName}.durable_objects.bindings]]`) {
          const m = line.match(/^\s*class_name\s*=\s*"([^"]+)"/);
          if (m) classes.push(m[1]);
        }
        if (section === `[[env.${envName}.migrations]]`) {
          hasMigrationsBlock = true;
          const m = line.match(/^\s*(new_classes|new_sqlite_classes|renamed_classes|deleted_classes)\s*=\s*\[(.*)\]/);
          if (m) for (const c of m[2].match(/"([^"]+)"/g) ?? []) migrated.add(c.slice(1, -1));
        }
      }
      const missing = classes.filter((c) => !migrated.has(c));
      console.log(JSON.stringify({ classes, missing, hasMigrationsBlock }));
    ' "$WRANGLER_FILE" "$env_name"
  )"

  classes="$(printf '%s' "$report" | bun -e 'const r = JSON.parse(await Bun.stdin.text()); console.log(r.classes.join(","));')"
  missing="$(printf '%s' "$report" | bun -e 'const r = JSON.parse(await Bun.stdin.text()); console.log(r.missing.join(","));')"

  if [ -z "$classes" ]; then
    pass "wrangler.toml env.$env_name Durable Object migrations (no DO bindings)"
    return
  fi

  if [ -z "$missing" ]; then
    pass "wrangler.toml env.$env_name Durable Object migrations cover: $classes"
  else
    fail "wrangler.toml env.$env_name Durable Object migrations" "missing [[env.$env_name.migrations]] coverage for classes: $missing"
  fi
}

check_deploy_workflow_gate() {
  local relative_path="$1"
  local deploy_script="$2"
  local workflow_file="$REPO_ROOT/$relative_path"
  local gate_line
  local deploy_line

  if [ ! -f "$workflow_file" ]; then
    fail "$relative_path exists" "missing file: $relative_path"
    return
  fi

  gate_line="$(grep -n "bun run check:release" "$workflow_file" | head -n 1 | cut -d: -f1 || true)"
  deploy_line="$(grep -n "bun run ${deploy_script}" "$workflow_file" | head -n 1 | cut -d: -f1 || true)"

  if [ -z "$deploy_line" ]; then
    fail "$relative_path runs $deploy_script" "missing deploy command: bun run $deploy_script"
    return
  fi

  if [ -n "$gate_line" ] && [ "$gate_line" -lt "$deploy_line" ]; then
    pass "$relative_path gates $deploy_script with check:release"
  else
    fail "$relative_path gates $deploy_script with check:release" "check:release must run before bun run $deploy_script"
  fi
}

check_public_read_perf_script() {
  local script_name="$1"
  local expected_mode="$2"
  local label="$3"
  local script

  script="$(json_script "$ROOT_PACKAGE_JSON" "$script_name")"
  if [ -z "$script" ]; then
    fail "$label" "missing script $script_name"
    return
  fi

  if [[ "$script" == *"scripts/public-read-performance.ts"* && "$script" == *"--mode ${expected_mode}"* ]]; then
    pass "$label"
  else
    fail "$label" "expected $script_name to run scripts/public-read-performance.ts --mode ${expected_mode}, got $script"
  fi
}

ROOT_PACKAGE_JSON="$REPO_ROOT/package.json"
CHANGELOG_FILE="$REPO_ROOT/CHANGELOG.md"
API_VERSION_FILE="$REPO_ROOT/apps/api/src/version.ts"
WRANGLER_FILE="$REPO_ROOT/apps/api/wrangler.toml"
API_PACKAGE_JSON="$REPO_ROOT/apps/api/package.json"
PRODUCTION_ENV="production"

if [ ! -f "$ROOT_PACKAGE_JSON" ]; then
  fail "package.json exists" "missing file: package.json"
  echo
  echo "Release readiness: NO-GO"
  exit 1
fi

ROOT_VERSION="$(json_version "$ROOT_PACKAGE_JSON")"
pass "package.json version: $ROOT_VERSION"

check_public_read_perf_script "perf:public-read:local" "local" "package.json wires local public read perf proof"
check_public_read_perf_script "perf:public-read:remote" "remote" "package.json wires deployed public read perf proof"

check_package_version "apps/admin/package.json" "$ROOT_VERSION"
check_package_version "apps/api/package.json" "$ROOT_VERSION"
check_package_version "packages/schemas/package.json" "$ROOT_VERSION"

# Every publishable npm package (the SAME list scripts/publish-packages.ts and
# its --check-tag release gate read) must move in lockstep with the root
# version; drift silently publishes old code on tag releases. The list is
# imported from the script directory (source of truth), while versions are
# verified under $REPO_ROOT.
PUBLISHABLE_DIRS="$(
  SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
  bun -e 'try { const m = await import("file://" + process.argv[1]); console.log((m.PUBLISHABLE_PACKAGES ?? []).map((p) => p.dir).join("\n")); } catch { process.exit(1); }' "$SCRIPT_DIR/publish-packages.ts" || true
)"
if [ -z "$PUBLISHABLE_DIRS" ]; then
  fail "publishable package list readable" "could not import PUBLISHABLE_PACKAGES from scripts/publish-packages.ts"
else
  while IFS= read -r publishable_dir; do
    [ -n "$publishable_dir" ] && check_package_version "$publishable_dir/package.json" "$ROOT_VERSION"
  done <<< "$PUBLISHABLE_DIRS"
fi

if [ -f "$API_VERSION_FILE" ]; then
  API_VERSION="$(sed -n "s/.*API_VERSION = '\\([^']*\\)'.*/\\1/p" "$API_VERSION_FILE" | head -n 1)"
  if [ "$API_VERSION" = "$ROOT_VERSION" ]; then
    pass "apps/api/src/version.ts matches package.json: $API_VERSION"
  else
    fail "apps/api/src/version.ts matches package.json" "expected $ROOT_VERSION, got ${API_VERSION:-<missing>}"
  fi
else
  fail "apps/api/src/version.ts exists" "missing file: apps/api/src/version.ts"
fi

if [ -f "$CHANGELOG_FILE" ]; then
  if grep -q -F "## [Unreleased]" "$CHANGELOG_FILE"; then
    pass "CHANGELOG.md keeps an [Unreleased] section"
  else
    fail "CHANGELOG.md keeps an [Unreleased] section" "missing heading: ## [Unreleased]"
  fi

  if grep -q -F "## [$ROOT_VERSION]" "$CHANGELOG_FILE"; then
    pass "CHANGELOG.md contains release entry for $ROOT_VERSION"
  else
    fail "CHANGELOG.md contains release entry for $ROOT_VERSION" "missing heading: ## [$ROOT_VERSION]"
  fi
else
  fail "CHANGELOG.md exists" "missing file: CHANGELOG.md"
fi

if [ -f "$WRANGLER_FILE" ]; then
  PLACEHOLDER_MATCHES="$(grep -n -E "STAGING_DATABASE_ID|STAGING_KV_NAMESPACE_ID|PRODUCTION_DATABASE_ID|PRODUCTION_KV_NAMESPACE_ID|LOCAL_[A-Z_]+" "$WRANGLER_FILE" || true)"
  if [ -z "$PLACEHOLDER_MATCHES" ]; then
    pass "wrangler.toml Cloudflare binding placeholders removed"
  else
    fail "wrangler.toml Cloudflare binding placeholders removed" "$PLACEHOLDER_MATCHES"
  fi

  if grep -q -E "^\[env\.${PRODUCTION_ENV}\]" "$WRANGLER_FILE"; then
    pass "wrangler.toml defines production environment: $PRODUCTION_ENV"
  else
    fail "wrangler.toml defines production environment: $PRODUCTION_ENV" "missing [env.${PRODUCTION_ENV}]"
  fi

  check_env_migrations_dir "staging"
  check_env_migrations_dir "$PRODUCTION_ENV"
  check_env_do_migrations "staging"
  check_env_do_migrations "$PRODUCTION_ENV"
else
  fail "apps/api/wrangler.toml exists" "missing file: apps/api/wrangler.toml"
fi

check_env_database_id_parity "staging" ".github/workflows/deploy-staging.yml" "STAGING_DATABASE_ID"
check_env_database_id_parity "$PRODUCTION_ENV" ".github/workflows/deploy-production.yml" "PRODUCTION_DATABASE_ID"

if [ -f "$API_PACKAGE_JSON" ]; then
  # Tool-aware environment selection, proven against the pinned CLIs
  # (cf 1.0.0-beta.14 delegates to wrangler ^4.148):
  #   - `cf deploy --mode <env>` is the ONLY supported way to pick a wrangler
  #     [env.X] block through the cf CLI; `cf deploy --env <env>` is rejected
  #     (exit 1), and a bogus --mode value SILENTLY falls back to top-level
  #     bindings (a staging deploy would hit production resources).
  #   - bare `wrangler deploy` uses `--env <env>`.
  # So the required flag depends on which tool the script invokes.
  for deploy_script_name in deploy:staging deploy:production; do
    if [ "$deploy_script_name" = "deploy:production" ]; then
      expect_env="$PRODUCTION_ENV"
    else
      expect_env="staging"
    fi
    DEPLOY_SCRIPT="$(json_script "$API_PACKAGE_JSON" "$deploy_script_name")"
    if [[ "$DEPLOY_SCRIPT" == *"cf deploy"* ]]; then
      if [[ "$DEPLOY_SCRIPT" == *"--mode ${expect_env}"* && "$DEPLOY_SCRIPT" != *"--mode ${expect_env}[A-Za-z0-9_-]"* ]]; then
        pass "apps/api ${deploy_script_name} targets env: ${expect_env}"
      else
        fail "apps/api ${deploy_script_name} targets env: ${expect_env}" \
          "cf deploy must select the environment with --mode ${expect_env} (cf CLI rejects --env; an unknown or missing --mode silently resolves TOP-LEVEL bindings): got ${DEPLOY_SCRIPT:-<missing>}"
      fi
    elif [[ "$DEPLOY_SCRIPT" == *"wrangler deploy"* ]]; then
      if [[ "$DEPLOY_SCRIPT" == *"--env ${expect_env}"* && "$DEPLOY_SCRIPT" != *"--env ${expect_env}[A-Za-z0-9_-]"* ]]; then
        pass "apps/api ${deploy_script_name} targets env: ${expect_env}"
      else
        fail "apps/api ${deploy_script_name} targets env: ${expect_env}" \
          "wrangler deploy must select the environment with --env ${expect_env}: got ${DEPLOY_SCRIPT:-<missing>}"
      fi
    else
      fail "apps/api ${deploy_script_name} targets env: ${expect_env}" \
        "expected 'cf deploy --mode ${expect_env}' or 'wrangler deploy --env ${expect_env}': got ${DEPLOY_SCRIPT:-<missing>}"
    fi
  done
else
  fail "apps/api/package.json exists" "missing file: apps/api/package.json"
fi

check_deploy_workflow_gate ".github/workflows/deploy-staging.yml" "deploy:staging"
check_deploy_workflow_gate ".github/workflows/deploy-production.yml" "deploy:production"

echo
if [ "$FAILURES" -eq 0 ]; then
  echo "Release readiness: GO"
  exit 0
fi

echo "Release readiness: NO-GO"
exit 1
