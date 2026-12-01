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

# Visible but non-blocking: an operator decision that does not stop a remote
# deploy must still appear in the release report, never disappear from it.
warn() {
  echo "[WARN] $1"
  if [ "${2:-}" != "" ]; then
    echo "       ${2}"
  fi
}

# Every structural read below (package.json versions, wrangler.toml sections,
# workflow YAML) is bun-backed. A missing bun binary must FAIL the checks that
# depend on it, never silently yield empty strings that compare equal and get
# reported as [PASS].
RUNTIME_OK=1
if ! command -v bun >/dev/null 2>&1; then
  RUNTIME_OK=0
fi

json_version() {
  bun -e 'const file = process.argv[1]; const pkg = JSON.parse(await Bun.file(file).text()); console.log(pkg.version ?? "");' "$1" 2>/dev/null
}

json_script() {
  bun -e 'const file = process.argv[1]; const script = process.argv[2]; const pkg = JSON.parse(await Bun.file(file).text()); console.log(pkg.scripts?.[script] ?? "");' "$1" "$2" 2>/dev/null
}

check_package_version() {
  local relative_path="$1"
  local absolute_path="$REPO_ROOT/$relative_path"
  local expected_version="$2"

  if [ ! -f "$absolute_path" ]; then
    fail "$relative_path exists" "missing file: $relative_path"
    return
  fi

  # An unreadable root version must not turn every lockstep comparison into a
  # vacuous "" == "" pass.
  if [ -z "$expected_version" ]; then
    fail "$relative_path version matches root package.json" "root package.json version is unreadable; refusing to compare $relative_path against an empty version"
    return
  fi

  local actual_version
  actual_version="$(json_version "$absolute_path" || true)"
  if [ -z "$actual_version" ]; then
    fail "$relative_path version matches root package.json" "could not read a version from $relative_path (bun unavailable or malformed JSON); expected $expected_version"
    return
  fi
  if [ "$actual_version" = "$expected_version" ]; then
    pass "$relative_path version: $actual_version"
  else
    fail "$relative_path version matches root package.json" "expected $expected_version, got $actual_version"
  fi
}

# ---------------------------------------------------------------------------
# wrangler.toml is parsed ONCE here with a single deterministic line scanner
# (previously the same file was hand-parsed three different ways with
# mutually inconsistent section-boundary handling). The scanner tracks the
# current table header per line, so classification is section-scoped and
# order-independent, and it tolerates trailing comments on headers.
# Output JSON:
# {
#   envs: { <name>: { database_id, migrations_dir, do_binding_headers,
#                     classes: [], migrated: [], missing: [] } },
#   remote_placeholders:  ["<line>:<raw>", ...],  # inside [env.X...] sections
#   default_placeholders: ["<line>:<raw>", ...],  # everywhere else
#   default_classes:            [...],  # class_name values in the DEFAULT
#   default_do_binding_headers: N,      # [[durable_objects.bindings]] section
# }
# ---------------------------------------------------------------------------
WRANGLER_REPORT=""

build_wrangler_report() {
  [ "$RUNTIME_OK" -eq 1 ] || return 0
  WRANGLER_REPORT="$(
    bun -e '
      const file = process.argv[1];
      const text = await Bun.file(file).text();
      const lines = text.split("\n");
      const HEADER = /^\s*(\[\[[^\]]*\]\]|\[[^\]]*\])(?:\s+#.*)?$/;
      const KEY = /^\s*(database_id|id)\s*=/;
      const PH = /"(STAGING|PRODUCTION|LOCAL)_[A-Z_]+"/;
      const envFor = (sec) => {
        const m = sec.match(/^\[+env\.([A-Za-z0-9_-]+)/);
        return m ? m[1] : null;
      };
      const envs = {};
      const ensureEnv = (name) => {
        if (!envs[name]) {
          envs[name] = { database_id: "", migrations_dir: "", do_binding_headers: 0, classes: [], migrated: [], missing: [] };
        }
        return envs[name];
      };
      const remotePlaceholders = [];
      const defaultPlaceholders = [];
      const defaultClasses = [];
      let defaultDoHeaders = 0;
      let section = "";
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const hdr = line.match(HEADER);
        if (hdr) {
          section = hdr[1].replace(/\s+/g, "");
          const en = envFor(section);
          if (en) {
            const e = ensureEnv(en);
            if (section === `[[env.${en}.durable_objects.bindings]]`) e.do_binding_headers += 1;
          } else if (section === "[[durable_objects.bindings]]") {
            // The DEFAULT (local) section DO bindings are the reference set for
            // G-4: an env block that parses no DO classes at all while the default
            // block binds them is a renamed or misspelled env table, not an
            // environment that genuinely has no Durable Objects.
            defaultDoHeaders += 1;
          }
          continue;
        }
        const envName = envFor(section);
        if (KEY.test(line) && PH.test(line)) {
          if (envName !== null) remotePlaceholders.push((i + 1) + ":" + line);
          else defaultPlaceholders.push((i + 1) + ":" + line);
        }
        if (envName === null) {
          if (section === "[[durable_objects.bindings]]") {
            const m = line.match(/^\s*class_name\s*=\s*"([^"]+)"/);
            if (m && !defaultClasses.includes(m[1])) defaultClasses.push(m[1]);
          }
          continue;
        }
        const env = ensureEnv(envName);
        if (section === `[[env.${envName}.d1_databases]]`) {
          if (!env.database_id) {
            const m = line.match(/^\s*database_id\s*=\s*"([^"]+)"/);
            if (m) env.database_id = m[1];
          }
          if (!env.migrations_dir) {
            const m = line.match(/^\s*migrations_dir\s*=\s*"([^"]+)"/);
            if (m) env.migrations_dir = m[1];
          }
        }
        if (section === `[[env.${envName}.durable_objects.bindings]]`) {
          const m = line.match(/^\s*class_name\s*=\s*"([^"]+)"/);
          if (m) env.classes.push(m[1]);
        }
        if (section === `[[env.${envName}.migrations]]`) {
          const m = line.match(/^\s*(new_classes|new_sqlite_classes|renamed_classes|deleted_classes)\s*=\s*\[(.*)\]/);
          if (m) for (const c of m[2].match(/"([^"]+)"/g) ?? []) {
            const name = c.slice(1, -1);
            if (!env.migrated.includes(name)) env.migrated.push(name);
          }
        }
      }
      for (const e of Object.values(envs)) {
        e.missing = e.classes.filter((c) => !e.migrated.includes(c));
      }
      console.log(JSON.stringify({
        envs,
        remote_placeholders: remotePlaceholders,
        default_placeholders: defaultPlaceholders,
        default_classes: defaultClasses,
        default_do_binding_headers: defaultDoHeaders,
      }));
    ' "$WRANGLER_FILE" 2>/dev/null || true
  )"
}

# Evaluates a JS expression against the parsed wrangler report. Prints the
# result (arrays are newline-joined, null/undefined become empty) and exits
# non-zero when the report is missing/unreadable so callers can fail closed.
#
# CALLERS MUST CHECK THE EXIT STATUS. "The report says there are none" and "the
# report could not be read" both print an empty string, so swallowing the status
# (e.g. `|| true`) turns an unverifiable check into a PASS.
wrangler_query() {
  if [ -z "$WRANGLER_REPORT" ]; then
    return 1
  fi
  printf '%s' "$WRANGLER_REPORT" | bun -e '
    const expr = process.argv[1];
    let r;
    try { r = JSON.parse(await Bun.stdin.text()); } catch { process.exit(2); }
    let out;
    try { out = new Function("r", "return ((" + expr + ") ?? \"\")")(r); } catch { process.exit(3); }
    if (Array.isArray(out)) out = out.join("\n");
    console.log(out);
  ' "$1" 2>/dev/null
}

check_env_migrations_dir() {
  local env_name="$1"
  local expected_dir="drizzle/migrations"
  local actual_dir=""

  actual_dir="$(wrangler_query "r.envs[\"$env_name\"]?.migrations_dir" || true)"

  if [ "$actual_dir" = "$expected_dir" ]; then
    pass "wrangler.toml env.$env_name D1 migrations_dir: $actual_dir"
  else
    fail "wrangler.toml env.$env_name D1 migrations_dir" "expected $expected_dir, got ${actual_dir:-<missing>}"
  fi
}

wrangler_env_database_id() {
  wrangler_query "r.envs[\"$1\"]?.database_id" 2>/dev/null || true
}

check_env_do_migrations() {
  local env_name="$1"
  local label="wrangler.toml env.$env_name Durable Object migrations"
  local classes="" headers="" missing="" default_classes="" default_headers=""
  local classes_status=0 headers_status=0 missing_status=0 default_status=0 default_headers_status=0

  if [ -z "$WRANGLER_REPORT" ]; then
    fail "$label" "wrangler.toml could not be parsed (bun unavailable or parser error); DO migration coverage is unverifiable"
    return
  fi

  # Every read below keeps its exit status: an empty value from a FAILED query is
  # a parse failure, never "zero Durable Objects".
  classes="$(wrangler_query "r.envs[\"$env_name\"]?.classes?.join(\",\") ?? \"\"")" || classes_status=$?
  headers="$(wrangler_query "r.envs[\"$env_name\"]?.do_binding_headers ?? 0")" || headers_status=$?
  missing="$(wrangler_query "r.envs[\"$env_name\"]?.missing?.join(\",\") ?? \"\"")" || missing_status=$?
  default_classes="$(wrangler_query "r.default_classes?.join(\",\") ?? \"\"")" || default_status=$?
  default_headers="$(wrangler_query "r.default_do_binding_headers ?? 0")" || default_headers_status=$?

  if [ "$classes_status" -ne 0 ] || [ "$headers_status" -ne 0 ] || [ "$missing_status" -ne 0 ] ||
     [ "$default_status" -ne 0 ] || [ "$default_headers_status" -ne 0 ]; then
    fail "$label" "could not evaluate the parsed wrangler report (bun unavailable or corrupt report); DO migration coverage is unverifiable"
    return
  fi

  if [ -z "$classes" ]; then
    if [ "$headers" != "0" ]; then
      # An empty parse next to a present bindings header is a PARSE FAILURE,
      # not evidence of an environment without Durable Objects.
      fail "$label" "parse failure: ${headers:-<unknown>} [[env.$env_name.durable_objects.bindings]] header(s) present but no class_name entries were parsed"
    elif [ -n "$default_classes" ] || [ "$default_headers" != "0" ]; then
      # G-4: the default/local section binds Durable Objects but this remote
      # environment parses none. A renamed or deleted
      # [[env.$env_name.durable_objects.bindings]] table produces exactly this
      # shape, and it would ship with zero DO coverage verification.
      fail "$label" "no [[env.$env_name.durable_objects.bindings]] entries were parsed while the default [[durable_objects.bindings]] section binds ${default_classes:-$default_headers table(s)}; a misspelled or removed env DO table silently drops DO coverage — verify the table name"
    else
      pass "$label (no DO bindings)"
    fi
    return
  fi

  if [ -z "$missing" ]; then
    pass "$label cover: $classes"
  else
    fail "$label" "missing [[env.$env_name.migrations]] coverage for classes: $missing"
  fi
}

check_deploy_workflow_gate() {
  local relative_path="$1"
  local deploy_script="$2"
  local workflow_file="$REPO_ROOT/$relative_path"
  local label="$relative_path gates $deploy_script with check:release"
  local legacy_detail="check:release must run before bun run $deploy_script"

  if [ ! -f "$workflow_file" ]; then
    fail "$relative_path exists" "missing file: $relative_path"
    return
  fi

  if [ "$RUNTIME_OK" -eq 0 ]; then
    fail "$label" "bun runtime unavailable: the workflow job graph cannot be verified, so $legacy_detail"
    return
  fi

  # Proves the job graph, not string positions: the deploy step must either be
  # preceded by a real (non-comment, non-echo) gate step in its own job, or
  # live in a job that transitively needs a job with such a gate step; neither
  # the gate step nor the deploy step may be continue-on-error.
  local report ok detail
  report="$(
    bun -e '
      const file = process.argv[1];
      const deployCmd = "bun run " + process.argv[2];
      const gateCmd = "bun run check:release";
      const legacy = "check:release must run before " + deployCmd;
      const details = [];
      let doc = null;
      try {
        doc = Bun.YAML.parse(await Bun.file(file).text());
      } catch (e) {
        console.log(JSON.stringify({ ok: false, details: ["could not parse workflow YAML job graph: " + String((e && e.message) || e)] }));
        process.exit(0);
      }
      const coe = (step) => {
        const v = step?.["continue-on-error"];
        if (v === undefined || v === false) return false;
        if (typeof v === "string") return v.trim().toLowerCase() !== "false";
        return Boolean(v);
      };
      const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const runsCmd = (step, cmd) => {
        if (typeof step?.run !== "string") return false;
        const re = new RegExp("^(?:.*(?:&&|\\|\\||;)\\s*)?" + esc(cmd) + "(?![A-Za-z0-9_-])");
        for (const rawLine of step.run.split("\n")) {
          const line = rawLine.trim();
          if (!line || line.startsWith("#")) continue;
          if (re.test(line)) return true;
        }
        return false;
      };
      const needsOf = (job) => {
        const n = job?.needs;
        if (!n) return [];
        return Array.isArray(n) ? n.map(String) : [String(n)];
      };
      const jobsAll = doc?.jobs ?? {};
      let jobs = Object.entries(jobsAll);
      let synthetic = false;
      if (jobs.length === 0 && Array.isArray(doc?.steps)) {
        jobs = [["<inline>", { steps: doc.steps }]];
        synthetic = true;
      }
      let deployFound = false;
      for (const [jobId, job] of jobs) {
        const steps = Array.isArray(job?.steps) ? job.steps : [];
        const deployIdxs = steps.map((s, i) => (runsCmd(s, deployCmd) ? i : -1)).filter((i) => i >= 0);
        if (deployIdxs.length === 0) continue;
        deployFound = true;
        const firstDeploy = deployIdxs[0];
        for (const i of deployIdxs) {
          if (coe(steps[i])) {
            details.push("job " + jobId + ": deploy step " + i + " sets continue-on-error, so a failed deploy would not fail the workflow");
          }
        }
        const inJobGate = steps.some((s, i) => i < firstDeploy && runsCmd(s, gateCmd) && !coe(s));
        if (inJobGate) continue;
        const seen = new Set();
        const stack = needsOf(job);
        let ancestorGate = false;
        while (stack.length > 0) {
          const id = stack.pop();
          if (seen.has(id)) continue;
          seen.add(id);
          const anc = jobsAll[id];
          if (!anc) continue;
          if (Array.isArray(anc.steps) && anc.steps.some((s) => runsCmd(s, gateCmd) && !coe(s))) {
            ancestorGate = true;
            break;
          }
          for (const n of needsOf(anc)) stack.push(n);
        }
        if (!ancestorGate) {
          if (synthetic) {
            details.push("workflow runs " + deployCmd + " without a preceding " + gateCmd + " step: " + legacy);
          } else {
            details.push("job " + jobId + ": " + legacy + " (the gate must be a real step earlier in this job or in a job it transitively needs, without continue-on-error)");
          }
        }
      }
      if (!deployFound) details.push("missing deploy command: " + deployCmd);
      console.log(JSON.stringify({ ok: details.length === 0, details }));
    ' "$workflow_file" "$deploy_script" 2>/dev/null || true
  )"

  ok="$(printf '%s' "$report" | bun -e 'try { const r = JSON.parse(await Bun.stdin.text()); console.log(r.ok === true ? "true" : "false"); } catch { console.log("false"); }' 2>/dev/null || echo false)"
  detail="$(printf '%s' "$report" | bun -e 'try { const r = JSON.parse(await Bun.stdin.text()); console.log((r.details ?? []).join("\n")); } catch { console.log("workflow job graph report unreadable (bun unavailable or invalid output); " + process.argv[1]); }' "$legacy_detail" 2>/dev/null || true)"

  if [ "$ok" = "true" ]; then
    pass "$label"
  else
    fail "$label" "${detail:-$legacy_detail}"
  fi
}

check_public_read_perf_script() {
  local script_name="$1"
  local expected_mode="$2"
  local label="$3"
  local script

  script="$(json_script "$ROOT_PACKAGE_JSON" "$script_name" || true)"
  if [ -z "$script" ]; then
    fail "$label" "missing script $script_name"
    return
  fi

  if [[ "$script" == *"scripts/public-read-performance.ts"* && "$script" == *"--mode ${expected_mode}"* ]]; then
    # The DEPLOYED proof must not tolerate an empty result set: an unseeded or
    # mis-routed production endpoint would otherwise "pass" a performance gate by
    # measuring nothing. (--allow-empty is a local-dev convenience only.)
    if [ "$expected_mode" = "remote" ] && [[ "$script" == *"--allow-empty"* ]]; then
      fail "$label" "the remote/deployed public read perf proof must not pass --allow-empty (an empty deployed list is a failed proof, not a passing one): got $script"
      return
    fi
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

if [ "$RUNTIME_OK" -eq 0 ]; then
  fail "bun runtime available" "bun not found on PATH: every package.json, wrangler.toml and workflow check below is unverifiable and must fail closed"
fi

if [ ! -f "$ROOT_PACKAGE_JSON" ]; then
  fail "package.json exists" "missing file: package.json"
  echo
  echo "Release readiness: NO-GO"
  exit 1
fi

ROOT_VERSION=""
if [ "$RUNTIME_OK" -eq 1 ]; then
  ROOT_VERSION="$(json_version "$ROOT_PACKAGE_JSON" || true)"
fi
if [ -z "$ROOT_VERSION" ]; then
  fail "package.json version readable" "could not read a non-empty version from package.json (bun unavailable or file malformed); version checks cannot proceed"
else
  pass "package.json version: $ROOT_VERSION"
fi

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
  bun -e 'try { const m = await import("file://" + process.argv[1]); console.log((m.PUBLISHABLE_PACKAGES ?? []).map((p) => p.dir).join("\n")); } catch { process.exit(1); }' "$SCRIPT_DIR/publish-packages.ts" 2>/dev/null || true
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
  if [ -z "$ROOT_VERSION" ]; then
    fail "apps/api/src/version.ts matches package.json" "root package.json version unreadable; cannot verify $API_VERSION_FILE against it"
  elif [ "$API_VERSION" = "$ROOT_VERSION" ]; then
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

  if [ -z "$ROOT_VERSION" ]; then
    fail "CHANGELOG.md contains release entry for current version" "root package.json version unreadable; cannot locate release heading"
  elif grep -q -F "## [$ROOT_VERSION]" "$CHANGELOG_FILE"; then
    pass "CHANGELOG.md contains release entry for $ROOT_VERSION"
  else
    fail "CHANGELOG.md contains release entry for $ROOT_VERSION" "missing heading: ## [$ROOT_VERSION]"
  fi
else
  fail "CHANGELOG.md exists" "missing file: CHANGELOG.md"
fi

if [ -f "$WRANGLER_FILE" ]; then
  build_wrangler_report

  if [ -z "$WRANGLER_REPORT" ]; then
    fail "wrangler.toml Cloudflare binding placeholders removed" "wrangler.toml could not be parsed (bun unavailable or parser error)"
    fail "wrangler.toml default bindings placeholder classification" "wrangler.toml could not be parsed (bun unavailable or parser error)"
  else
    # G-3: keep the evaluator status. `wrangler_query` returns 1 on an empty
    # report and its inner `bun -e` exits 2 (report JSON unparseable) or 3
    # (expression error); `|| true` discarded all of it, so "could not read the
    # config" and "there were no placeholders" produced the identical empty string
    # and the gate printed PASS exactly when it had failed to check.
    REMOTE_PLACEHOLDERS=""
    DEFAULT_PLACEHOLDERS=""
    remote_status=0
    default_status=0
    REMOTE_PLACEHOLDERS="$(wrangler_query "r.remote_placeholders")" || remote_status=$?
    DEFAULT_PLACEHOLDERS="$(wrangler_query "r.default_placeholders")" || default_status=$?

    if [ "$remote_status" -ne 0 ]; then
      fail "wrangler.toml Cloudflare binding placeholders removed" "could not evaluate the parsed wrangler report (exit $remote_status: bun unavailable or corrupt report); placeholder removal is unverifiable"
    elif [ -z "$REMOTE_PLACEHOLDERS" ]; then
      pass "wrangler.toml Cloudflare binding placeholders removed"
    else
      fail "wrangler.toml Cloudflare binding placeholders removed" "$REMOTE_PLACEHOLDERS"
    fi

    if [ "$default_status" -ne 0 ]; then
      # The default-placeholder scan only feeds a WARN below, but a report this
      # script cannot read is not a report it may draw conclusions from.
      fail "wrangler.toml default bindings placeholder classification" "could not evaluate the parsed wrangler report (exit $default_status: bun unavailable or corrupt report); default binding classification is unverifiable"
    elif [ -n "$DEFAULT_PLACEHOLDERS" ]; then
      warn "wrangler.toml default bindings use Wrangler emulator IDs" \
        "$DEFAULT_PLACEHOLDERS
         Use a named environment for remote deployment with configured D1 and KV bindings."
    fi
  fi

  if grep -q -E "^\[env\.${PRODUCTION_ENV}\]" "$WRANGLER_FILE"; then
    pass "wrangler.toml defines production environment: $PRODUCTION_ENV"
  else
    fail "wrangler.toml defines production environment: $PRODUCTION_ENV" "missing [env.${PRODUCTION_ENV}]"
  fi

  for env_name in staging "$PRODUCTION_ENV"; do
    if [ -n "$(wrangler_env_database_id "$env_name")" ]; then
      pass "wrangler.toml env.$env_name defines a D1 database ID"
    else
      fail "wrangler.toml env.$env_name defines a D1 database ID"
    fi
    check_env_migrations_dir "$env_name"
    check_env_do_migrations "$env_name"
  done
else
  fail "apps/api/wrangler.toml exists" "missing file: apps/api/wrangler.toml"
fi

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
    DEPLOY_SCRIPT="$(json_script "$API_PACKAGE_JSON" "$deploy_script_name" || true)"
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
