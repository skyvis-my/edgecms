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

  # An unreadable root version must not turn every lockstep comparison into a
  # vacuous "" == "" pass (MAIN parity).
  if [ -z "$expected_version" ]; then
    fail "$relative_path version matches root package.json" "root package.json version is unreadable; refusing to compare $relative_path against an empty version"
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

check_secret_scan() {
  local label="secret scan: no committed credentials in git-tracked files"
  local scanner="$REPO_ROOT/scripts/secret-scan.ts"

  if ! command -v bun >/dev/null 2>&1; then
    fail "$label" "bun runtime unavailable: tracked files cannot be read, so a committed credential would pass this gate unseen (fail closed)"
    return
  fi
  if [ ! -f "$scanner" ]; then
    fail "$label" "scanner helper scripts/secret-scan.ts is missing: nothing was scanned (fail closed)"
    return
  fi

  local report report_status
  report="$(bun "$scanner" "$REPO_ROOT" 2>&1)"
  report_status=$?

  local scan_verdict="" scan_detail="" scan_mode="" scan_note="" hits="" line
  while IFS= read -r line; do
    case "$line" in
      'MODE|'*) scan_mode="${line#MODE|}" ;;
      'NOTE|'*) scan_note="${line#NOTE|}" ;;
      'HIT|'*) hits="${hits}${line}
" ;;
      'SUMMARY|pass|'*) scan_verdict="pass"; scan_detail="${line#SUMMARY|pass|}" ;;
      'SUMMARY|fail|'*) scan_verdict="fail"; scan_detail="${line#SUMMARY|fail|}" ;;
    esac
  done <<< "$report"

  # A scanner that produced no verdict (crash, unreadable git) never counts as
  # clean; neither does a verdict that contradicts the exit status.
  if [ -z "$scan_verdict" ]; then
    fail "$label" "the secret scanner produced no verdict (exit $report_status): $(printf '%s' "$report" | tail -n 2 | tr '\n' ' ') - nothing was proven clean, so this step fails closed"
    return
  fi
  if [ "$scan_verdict" = "pass" ] && [ "$report_status" -ne 0 ]; then
    fail "$label" "scanner reported a clean scan but exited $report_status; the run is untrustworthy (fail closed)"
    return
  fi
  if [ "$scan_verdict" = "fail" ] && [ "$report_status" -eq 0 ]; then
    fail "$label" "scanner reported findings but exited 0; the scanner itself is broken (fail closed)"
    return
  fi

  if [ "$scan_mode" = "working-tree-fallback" ] && [ -n "$scan_note" ]; then
    warn "$label: git-tracked enumeration unavailable" "$scan_note"
  fi

  if [ "$scan_verdict" = "pass" ]; then
    pass "$label — $scan_detail"
    return
  fi

  local hit_detail=""
  if [ -n "$hits" ]; then
    hit_detail="$(printf '%s' "$hits" | sed -e 's/^HIT|//' -e 's/|/  /' -e 's/|/  /' | sed -e 's/^/         /')"
  fi
  fail "$label — $scan_detail" "$hit_detail"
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

# ---------------------------------------------------------------------------
# G-CF-ARTIFACT: gate the RESOLVED Cloudflare Build Output artifact.
#
# Why this exists: `cf deploy --mode <env>` resolves apps/api/cloudflare.config.ts
# and writes .cloudflare/output/v0/workers/default/worker.config.json. That
# artifact's `triggers` array REPLACES wrangler.toml's trigger set; it is not
# merged. When cloudflare.config.ts declared only triggers.queue(...), every
# `cf deploy` shipped a Worker with NO cron triggers while wrangler.toml still
# listed four, so handleScheduled could never run and the outbox relay, schedule
# reconciliation, R2 GC, cache-tag prune and both retention passes went silently
# dead. A textual TOML-vs-TS diff cannot see this; only the resolved artifact can.
#
# Contract:
#   - Expects are read from wrangler.toml (intent) and asserted against the
#     artifact (reality). src/runtime/cron-sweeps.test.ts already pins
#     wrangler.toml crons == CRON_SWEEPS keys, so the chain is code == toml == artifact.
#   - FAILS CLOSED: no bun, no cf deploy command, a failed dry-run, a missing
#     artifact, or unparsable JSON are all [FAIL]. It never silently passes.
#   - SKIP_CF_DRY_RUN=1 skips *generating* the artifact (for CI that already
#     built it) but still asserts on whatever is on disk, and FAILS if absent.
# ---------------------------------------------------------------------------
CF_OUTPUT_DIR="$REPO_ROOT/apps/api/.cloudflare/output/v0"

# Emit one "<STATUS>|<label>|<detail>" line per assertion on stdout.
cf_artifact_verdict_script() {
  cat <<'CFEOF'
const [wranglerFile, outputDir, envName] = process.argv.slice(1);
const emit = (status, label, detail) => console.log([status, label, detail ?? ""].join("|"));
const P = (l, d) => emit("PASS", l, d);
const F = (l, d) => emit("FAIL", l, d);
const W = (l, d) => emit("WARN", l, d);
const L = `cf deploy --mode ${envName} resolved artifact`;

// R9 P2-45: ONE placeholder predicate shared by every binding check. The
// old D1-only /LOCAL/ test let STAGING_/PRODUCTION_ placeholders PASS
// whenever both sides carried the same placeholder.
const PLACEHOLDER_ID = /^(LOCAL|STAGING|PRODUCTION)_[A-Z0-9_]+$/;
const isPlaceholderId = (v) => typeof v === "string" && PLACEHOLDER_ID.test(v);
// R11 P1-15: this repo SHIPS placeholder IDs by design (library release).
// In library scope a placeholder is expected — report it, don't fail the
// gate on the repo's own shipped state. Hosted scope stays fail-closed.
const LIBRARY_SCOPE = process.env.RELEASE_SCOPE === "library";

let toml;
try {
  toml = await Bun.file(wranglerFile).text();
} catch (e) {
  F(`${L}: wrangler.toml readable`, `cannot read ${wranglerFile}: ${e.message}`);
  process.exit(0);
}

// Section-scoped scan of the [env.X], [env.X.triggers] and
// [[env.X.d1_databases]] tables only, so the default block never leaks in.
let expName = "", expAccount = "", expDbId = "", cronsRaw = "", expDlq = "", expEnvironment = "", expSignup = "", expKvId = "", expMediaBucket = "";
const expConsumers = [];
const expProducers = [];
let curConsumer = null;
const dbIdsByEnv = {};
const dupDbEnvs = new Set();
let curBinding = "";
const expRoutes = [];
const expDoClasses = [];
const defaultDoClasses = [];
let expDoHeaders = 0;
let section = "";
for (const line of toml.split("\n")) {
  const h = line.match(/^\s*(\[\[[^\]]*\]\]|\[[^\]]*\])(?:\s+#.*)?$/);
  if (h) {
    section = h[1].replace(/\s+/g, "");
    if (section === `[[env.${envName}.queues.consumers]]`) { curConsumer = {}; expConsumers.push(curConsumer); }
    if (section === `[[env.${envName}.durable_objects.bindings]]`) expDoHeaders += 1;
    continue;
  }
  const isEnv = section === `[env.${envName}]`;
  const isTrig = section === `[env.${envName}.triggers]`;
  const isD1 = section === `[[env.${envName}.d1_databases]]`;
  const isVars = section === `[env.${envName}.vars]`;
  const isConsumer = section === `[[env.${envName}.queues.consumers]]`;
  const isProducer = section === `[[env.${envName}.queues.producers]]`;
  const isRoute = section === `[[env.${envName}.routes]]`;
  const isKv = section === `[[env.${envName}.kv_namespaces]]`;
  const isR2 = section === `[[env.${envName}.r2_buckets]]`;
  const isDo = section === `[[env.${envName}.durable_objects.bindings]]`;
  const isDefaultDo = section === `[[durable_objects.bindings]]`;
  const d1EnvMatch = section.match(/^\[\[env\.([^.\]]+)\.d1_databases\]\]$/);
  if (!isEnv && !isTrig && !isD1 && !isVars && !isConsumer && !isProducer && !isRoute && !isKv && !isR2 && !isDo && !isDefaultDo && !d1EnvMatch) continue;
  const bindMatch = line.match(/^\s*binding\s*=\s*"([^"]*)"/);
  if (bindMatch) curBinding = bindMatch[1];
  if (isDo || isDefaultDo) {
    const cm = line.match(/^\s*class_name\s*=\s*"([^"]*)"/);
    if (cm) (isDo ? expDoClasses : defaultDoClasses).push(cm[1]);
  }
  if (isVars) {
    const e = line.match(/^\s*ENVIRONMENT\s*=\s*"([^"]*)"/);
    if (e) expEnvironment = e[1];
    const sp = line.match(/^\s*SIGNUP_POLICY\s*=\s*"([^"]*)"/);
    if (sp) expSignup = sp[1];
  }
  if (d1EnvMatch) {
    const d = line.match(/^\s*database_id\s*=\s*"([^"]*)"/);
    if (d) {
      if (d1EnvMatch[1] in dbIdsByEnv && dbIdsByEnv[d1EnvMatch[1]] !== d[1]) {
        dupDbEnvs.add(d1EnvMatch[1] + ": " + dbIdsByEnv[d1EnvMatch[1]] + " vs " + d[1]);
      }
      if (!(d1EnvMatch[1] in dbIdsByEnv)) dbIdsByEnv[d1EnvMatch[1]] = d[1];
    }
  }
  if (isKv && curBinding === "CACHE") {
    const idm = line.match(/^\s*id\s*=\s*"([^"]*)"/);
    if (idm) expKvId = idm[1];
  }
  if (isR2 && curBinding === "MEDIA") {
    const bm = line.match(/^\s*bucket_name\s*=\s*"([^"]*)"/);
    if (bm) expMediaBucket = bm[1];
  }
  if (isConsumer && curConsumer) {
    const d = line.match(/^\s*dead_letter_queue\s*=\s*"([^"]*)"/);
    if (d) { expDlq = d[1]; curConsumer.deadLetterQueue = d[1]; }
    const q = line.match(/^\s*queue\s*=\s*"([^"]*)"/);
    if (q) curConsumer.queue = q[1];
    const sz = line.match(/^\s*max_batch_size\s*=\s*(\d+)/);
    if (sz) curConsumer.maxBatchSize = Number(sz[1]);
    const to = line.match(/^\s*max_batch_timeout\s*=\s*(\d+)/);
    if (to) curConsumer.maxBatchTimeout = Number(to[1]);
    const rt = line.match(/^\s*max_retries\s*=\s*(\d+)/);
    if (rt) curConsumer.maxRetries = Number(rt[1]);
  }
  if (isProducer) {
    const q = line.match(/^\s*queue\s*=\s*"([^"]*)"/);
    if (q) expProducers.push(q[1]);
  }
  if (isRoute) {
    const p = line.match(/^\s*pattern\s*=\s*"([^"]*)"/);
    if (p) expRoutes.push(p[1]);
  }
  if (isEnv) {
    const n = line.match(/^\s*name\s*=\s*"([^"]*)"/);
    if (n) expName = n[1];
    const a = line.match(/^\s*account_id\s*=\s*"([^"]*)"/);
    if (a) expAccount = a[1];
  }
  if (isD1) {
    const d = line.match(/^\s*database_id\s*=\s*"([^"]*)"/);
    if (d) expDbId = d[1];
  }
  if (isTrig) {
    const c = line.match(/^\s*crons\s*=\s*\[(.*)\]/);
    if (c) cronsRaw = c[1];
  }
}
const expCrons = [...cronsRaw.matchAll(/"([^"]*)"/g)].map((m) => m[1]);

// wrangler.toml side must itself be sane, or the comparison below is vacuous.
if (expName === "") F(`${L}: wrangler.toml defines env.${envName} name`, "no name key found in the env block; nothing to compare the artifact against");
if (expCrons.length === 0) F(`${L}: wrangler.toml declares env.${envName} crons`, "no crons found in [env." + envName + ".triggers]; the expected cron set is empty and the gate cannot prove anything");
if (dupDbEnvs.size > 0) F(`${L}: duplicate database_id declarations`, [...dupDbEnvs].join("; ") + " - wrangler.toml declares conflicting database_id values for the same env; remove the shadowed line(s)");
// R10 P2-48 (MAIN parity): env DO table must parse and cover the default
// DO classes; a misspelled/removed env table silently drops DO coverage.
const dupDoClasses = expDoClasses.filter((c, i) => expDoClasses.indexOf(c) !== i);
if (expDoClasses.length === 0 && expDoHeaders > 0) {
  F(`${L}: wrangler.toml env.${envName} DO bindings parse`, `parse failure: ${expDoHeaders} [[env.${envName}.durable_objects.bindings]] header(s) present but no class_name entries were parsed`);
} else if (expDoClasses.length === 0 && defaultDoClasses.length > 0) {
  F(`${L}: wrangler.toml env.${envName} DO bindings present`, `no [[env.${envName}.durable_objects.bindings]] entries were parsed while the default [[durable_objects.bindings]] section binds ${defaultDoClasses.join(", ")}; a misspelled or removed env DO table silently drops DO coverage - verify the table name`);
}
if (dupDoClasses.length > 0) {
  F(`${L}: duplicate DO class_name bindings`, `duplicate DO class(es) ${[...new Set(dupDoClasses)].join(", ")} in [[env.${envName}.durable_objects.bindings]] - remove the duplicate table(s)`);
}

const workerPath = `${outputDir}/workers/default/worker.config.json`;
const rootPath = `${outputDir}/config.json`;
const wf = Bun.file(workerPath);
if (!(await wf.exists())) {
  F(`${L}: worker.config.json exists`, `missing ${workerPath} - the cf dry-run did not produce a resolvable artifact; deployment config is UNVERIFIED`);
  process.exit(0);
}
let wc;
try {
  wc = JSON.parse(await wf.text());
} catch (e) {
  F(`${L}: worker.config.json parses`, `unparsable JSON in ${workerPath}: ${e.message}`);
  process.exit(0);
}
P(`${L}: worker.config.json exists and parses`, workerPath);

// 1. Worker name: proves --mode actually selected this environment's branch.
const gotName = typeof wc.name === "string" ? wc.name : "";
if (expName !== "" && gotName === expName) P(`${L}: worker name`, gotName);
else F(`${L}: worker name`, `expected ${expName || "<unreadable>"}, got ${gotName || "<missing>"} - --mode ${envName} resolved the wrong cloudflare.config.ts branch`);

// 2. THE P0 ASSERTION: cron triggers must survive into the shipped artifact.
const triggers = Array.isArray(wc.triggers) ? wc.triggers : [];
const gotCrons = triggers.filter((t) => t && t.type === "scheduled").map((t) => t.schedule);
// R9 P2-47: set-based missing/extra is duplicate-blind; compare multisets.
const dupCrons = (arr) => arr.filter((c, i) => arr.indexOf(c) !== i);
const expDupCrons = dupCrons(expCrons);
const gotDupCrons = dupCrons(gotCrons);
if (expDupCrons.length > 0) F(`${L}: duplicate crons in wrangler.toml`, `duplicate cron(s) ${[...new Set(expDupCrons)].join(", ")} in [env.${envName}.triggers] - remove the duplicate entries`);
if (gotDupCrons.length > 0) F(`${L}: duplicate crons in artifact`, `duplicate scheduled trigger(s) ${[...new Set(gotDupCrons)].join(", ")} in the resolved artifact - sweepsForCron would double-fire`);
const missing = expCrons.filter((c) => !gotCrons.includes(c));
const extra = gotCrons.filter((c) => !expCrons.includes(c));
if (expCrons.length > 0 && missing.length === 0 && extra.length === 0) {
  P(`${L}: cron triggers`, gotCrons.join(", "));
} else if (missing.length > 0) {
  F(`${L}: cron triggers`, `MISSING from the deployable artifact: ${missing.join(", ")} (artifact has [${gotCrons.join(", ") || "none"}]). handleScheduled will not fire, so the outbox relay, schedule reconciliation, asset GC, cache-tag prune and retention pruning all stay dead. Add triggers.scheduled({ schedule }) to cloudflare.config.ts env ${envName}.`);
} else if (extra.length > 0) {
  F(`${L}: cron triggers`, `undeclared schedule(s) in artifact: ${extra.join(", ")}. sweepsForCron() treats an unknown cron as "run every sweep", so each extra cron multiplies background work and can double-fire sweeps. Declare it in wrangler.toml [env.${envName}.triggers] or remove it from cloudflare.config.ts env ${envName}.`);
} else {
  P(`${L}: cron triggers`, gotCrons.join(", ") || "none declared");
}

// 3. Queue consumer must still be there (it was the only trigger before).
const queueTrigger = triggers.find((t) => t && t.type === "queue");
if (queueTrigger && typeof queueTrigger.name === "string" && queueTrigger.name !== "") {
  P(`${L}: queue consumer trigger`, queueTrigger.name);
} else {
  F(`${L}: queue consumer trigger`, "no triggers[] entry of type queue in the artifact; webhook delivery on queue traffic would stop");
}

// 3b. Queue DLQ must survive into the artifact: cf replaces triggers, so a
//     consumer without deadLetterQueue silently drops exhausted webhook
//     messages instead of landing them in the DLQ wrangler.toml declares.
if (expDlq === "") {
  F(`${L}: queue dead-letter queue`, "no dead_letter_queue found for [env." + envName + ".queues.consumers] in wrangler.toml; cannot verify the artifact DLQ");
} else if (queueTrigger && queueTrigger.deadLetterQueue === expDlq) {
  P(`${L}: queue dead-letter queue`, expDlq);
} else {
  F(`${L}: queue dead-letter queue`, `expected ${expDlq}, got ${queueTrigger ? String(queueTrigger.deadLetterQueue ?? "<missing>") : "<no queue trigger>"} - add deadLetterQueue to triggers.queue() in cloudflare.config.ts env ${envName}; without it exhausted webhook messages vanish instead of reaching the DLQ`);
}

// 3b2. The DLQ consumer trigger itself must exist (R6 P1 #15): the check
//      above only proves the FIRST queue trigger names a DLQ; without a
//      consumer bound to that queue, exhausted messages pile up unread.
if (expDlq !== "") {
  const dlqConsumer = triggers.find((t) => t && t.type === "queue" && (t.name === expDlq || (t.queue && t.queue.name === expDlq)));
  if (dlqConsumer) {
    P(`${L}: DLQ consumer trigger`, expDlq);
  } else {
    F(`${L}: DLQ consumer trigger`, `no queue trigger consuming ${expDlq} in the artifact; exhausted messages would pile up unread — add a triggers.queue() consumer for the DLQ in cloudflare.config.ts env ${envName}`);
  }
}

// 3a. Queue consumer numerics must match wrangler.toml (R9 P2-46).
for (const exp of expConsumers) {
  if (!exp.queue) continue;
  const trig = triggers.find((t) => t && t.type === "queue" && (t.name === exp.queue || (t.queue && t.queue.name === exp.queue)));
  if (!trig) {
    F(`${L}: queue consumer numerics`, `no artifact queue trigger for toml consumer ${exp.queue}; cannot compare maxBatchSize/maxBatchTimeout/maxRetries`);
    continue;
  }
  const drift = [];
  for (const k of ["maxBatchSize", "maxBatchTimeout", "maxRetries"]) {
    if (exp[k] !== undefined && trig[k] !== exp[k]) drift.push(`${k}: toml ${exp[k]} vs artifact ${String(trig[k] ?? "<missing>")}`);
  }
  if (drift.length === 0) P(`${L}: queue consumer numerics`, exp.queue);
  else F(`${L}: queue consumer numerics`, `${exp.queue} drift - ${drift.join("; ")}; align cloudflare.config.ts consumer settings with wrangler.toml [[env.${envName}.queues.consumers]]`);
}

// 3d. Producer queues must survive (R9 P2-46).
const producerBinding =
  wc.env && typeof wc.env === "object" ? wc.env.WEBHOOK_QUEUE : undefined;
const gotProducerQueue =
  producerBinding && typeof producerBinding === "object"
    ? String(producerBinding.queue ?? producerBinding.name ?? "")
    : "";
if (expProducers.length > 0) {
  if (gotProducerQueue !== "" && expProducers.includes(gotProducerQueue)) {
    P(`${L}: queue producer`, gotProducerQueue);
  } else {
    F(`${L}: queue producer`, `artifact WEBHOOK_QUEUE binds "${gotProducerQueue || "<missing>"}", wrangler.toml producers are [${expProducers.join(", ")}] - the deploy would produce to the wrong queue`);
  }
}

// 3c. Custom-domain fetch routes must survive: cf replaces wrangler.toml
//     routes just like triggers, so a cf deploy without matching
//     triggers.fetch({ pattern }) entries silently unpublishes the hostname
//     patterns (R5 P2 #56/#57). Vacuous PASS when the env declares no routes.
const gotRoutes = triggers.filter((t) => t && t.type === "fetch").map((t) => t.pattern);
const missingRoutes = expRoutes.filter((r) => !gotRoutes.includes(r));
const extraRoutes = gotRoutes.filter((r) => !expRoutes.includes(r));
if (missingRoutes.length === 0 && extraRoutes.length === 0) {
  P(`${L}: fetch routes`, expRoutes.join(", ") || "none declared");
} else {
  const parts = [];
  if (missingRoutes.length > 0) parts.push(`MISSING from the deployable artifact: ${missingRoutes.join(", ")} (artifact has [${gotRoutes.join(", ") || "none"}])`);
  if (extraRoutes.length > 0) parts.push(`UNDECLARED in wrangler.toml [env.${envName}.routes]: ${extraRoutes.join(", ")}`);
  F(`${L}: fetch routes`, `${parts.join("; ")}. Add triggers.fetch({ pattern, zone }) to cloudflare.config.ts env ${envName} for missing patterns, or declare the routes in wrangler.toml; without them the custom-domain patterns stop reaching this worker after a cf deploy`);
}

// 4. Every binding the worker code dereferences unconditionally.
const envBindings = wc.env && typeof wc.env === "object" ? wc.env : {};
const required = ["DB", "CACHE", "MEDIA", "ASSET_VECTORS", "WEBHOOK_QUEUE", "PUBLISH_SCHEDULER", "ASSETS"];
const missingBindings = required.filter((b) => !(b in envBindings));
if (missingBindings.length === 0) P(`${L}: required bindings present`, required.join(", "));
else F(`${L}: required bindings present`, `missing ${missingBindings.join(", ")} in the artifact env block (has ${Object.keys(envBindings).join(", ") || "none"})`);

// 4a. Binding VALUES must match wrangler.toml (R6 P1 #15): key presence
//     alone lets CACHE/MEDIA point at another environment's stores.
const gotKvId = envBindings.CACHE && typeof envBindings.CACHE.id === "string" ? envBindings.CACHE.id : "";
if (expKvId === "") {
  P(`${L}: CACHE kv id`, "not declared in wrangler.toml");
} else if (isPlaceholderId(expKvId) || isPlaceholderId(gotKvId)) {
  if (LIBRARY_SCOPE) P(`${L}: CACHE kv id`, `library scope: placeholder KV namespace id retained by design (toml ${expKvId || "<empty>"})`);
  else F(`${L}: CACHE kv id`, `placeholder KV namespace id (toml ${expKvId || "<empty>"}, artifact ${gotKvId || "<empty>"}) - replace the placeholder with the real namespace id`);
} else if (gotKvId === expKvId) {
  P(`${L}: CACHE kv id`, gotKvId);
} else {
  F(`${L}: CACHE kv id`, `artifact binds ${gotKvId || "<missing>"}, wrangler.toml env.${envName} declares ${expKvId} — the deploy would use the wrong KV namespace`);
}
const gotMediaBucket = envBindings.MEDIA && typeof envBindings.MEDIA.name === "string" ? envBindings.MEDIA.name : "";
if (expMediaBucket === "") {
  P(`${L}: MEDIA bucket`, "not declared in wrangler.toml");
} else if (isPlaceholderId(expMediaBucket) || isPlaceholderId(gotMediaBucket)) {
  if (LIBRARY_SCOPE) P(`${L}: MEDIA bucket`, `library scope: placeholder R2 bucket name retained by design (toml ${expMediaBucket || "<empty>"})`);
  else F(`${L}: MEDIA bucket`, `placeholder R2 bucket name (toml ${expMediaBucket || "<empty>"}, artifact ${gotMediaBucket || "<empty>"}) - replace the placeholder with the real bucket name`);
} else if (gotMediaBucket === expMediaBucket) {
  P(`${L}: MEDIA bucket`, gotMediaBucket);
} else {
  F(`${L}: MEDIA bucket`, `artifact binds ${gotMediaBucket || "<missing>"}, wrangler.toml env.${envName} declares ${expMediaBucket} — the deploy would use the wrong R2 bucket`);
}

// 4b. ENVIRONMENT plain-text var must survive: cf does not merge wrangler
//     [env.X.vars], so a cf deploy without ENVIRONMENT ships no environment
//     marker (dev-detection fails closed; the webhook destination policy
//     treats the worker as undeclared-environment).
const envVarRaw = envBindings.ENVIRONMENT;
const gotEnvironment =
  typeof envVarRaw === "string"
    ? envVarRaw
    : envVarRaw && typeof envVarRaw === "object"
      ? String(envVarRaw.value ?? envVarRaw.text ?? "")
      : "";
if (expEnvironment === "") {
  F(`${L}: ENVIRONMENT var`, "no ENVIRONMENT found in [env." + envName + ".vars] in wrangler.toml; cannot verify the artifact var");
} else if (gotEnvironment === expEnvironment) {
  P(`${L}: ENVIRONMENT var`, gotEnvironment);
} else {
  F(`${L}: ENVIRONMENT var`, `expected ${expEnvironment}, got ${gotEnvironment || "<missing>"} - add ENVIRONMENT: bindings.text("${expEnvironment}") to the env block in cloudflare.config.ts env ${envName}`);
}

// 4c. ENVIRONMENT identity + SIGNUP_POLICY (R6 P1 #15): the toml value
//     itself must name its own env block, or a both-sides swap passes 4b.
if (expEnvironment === envName) {
  P(`${L}: ENVIRONMENT identity`, envName);
} else {
  F(`${L}: ENVIRONMENT identity`, `wrangler.toml [env.${envName}.vars] ENVIRONMENT=${expEnvironment || "<missing>"} does not match its env block "${envName}" — a both-sides swap would pass the artifact ENVIRONMENT check`);
}
const signupVarRaw = envBindings.SIGNUP_POLICY;
const gotSignup =
  typeof signupVarRaw === "string"
    ? signupVarRaw
    : signupVarRaw && typeof signupVarRaw === "object"
      ? String(signupVarRaw.value ?? signupVarRaw.text ?? "")
      : "";
if (expSignup === "") {
  P(`${L}: SIGNUP_POLICY var`, "not declared in wrangler.toml");
} else if (gotSignup === expSignup) {
  P(`${L}: SIGNUP_POLICY var`, gotSignup);
} else {
  F(`${L}: SIGNUP_POLICY var`, `expected ${expSignup}, got ${gotSignup || "<missing>"} — add SIGNUP_POLICY: bindings.text("${expSignup}") to the env block in cloudflare.config.ts env ${envName}; without it the cf deploy runs on the code default instead of the declared policy`);
}

// 5. D1 target must be the environment's real database, not a placeholder or
//    another environment's. This is what catches the bogus/--mode-absent case.
const gotDbId = envBindings.DB && typeof envBindings.DB.id === "string" ? envBindings.DB.id : "";
if (expDbId === "") {
  F(`${L}: D1 database id`, "no database_id found for [env." + envName + "] in wrangler.toml; cannot verify the artifact targets the right database");
} else if (isPlaceholderId(expDbId) || isPlaceholderId(gotDbId) || /LOCAL/.test(expDbId)) {
  if (LIBRARY_SCOPE) P(`${L}: D1 database id`, `library scope: placeholder database_id retained by design (toml ${expDbId || "<empty>"})`);
  else F(`${L}: D1 database id`, `database_id is a placeholder (toml ${expDbId || "<empty>"}, artifact ${gotDbId || "<empty>"}) - replace the placeholder with the real database id`);
} else if (gotDbId === expDbId) {
  P(`${L}: D1 database id`, gotDbId);
} else {
  F(`${L}: D1 database id`, `artifact binds ${gotDbId || "<missing>"}, wrangler.toml env.${envName} declares ${expDbId} - the deploy would write to the wrong database`);
}

// 5b. Cross-env DB consistency (R6 P1 #15): both env blocks must not share
//     a database_id, and this env's artifact must not bind the OTHER env's.
const otherEnvName = envName === "staging" ? "production" : "staging";
const otherDbId = dbIdsByEnv[otherEnvName] || "";
if (otherDbId !== "" && expDbId !== "" && otherDbId === expDbId) {
  F(`${L}: cross-env D1 isolation`, `wrangler.toml env.${envName} and env.${otherEnvName} declare the SAME database_id — deploys would share one database`);
} else if (otherDbId !== "" && gotDbId !== "" && gotDbId === otherDbId && gotDbId !== expDbId) {
  F(`${L}: cross-env D1 isolation`, `artifact binds the env.${otherEnvName} database (${gotDbId}) while resolving env.${envName} — wrong-environment deploy`);
} else {
  P(`${L}: cross-env D1 isolation`, otherDbId ? `env.${otherEnvName} db ${otherDbId} distinct` : "no sibling env declared");
}

// 6. Account must match, from the sibling config.json.
const cfFile = Bun.file(rootPath);
let acct = "";
let buildMode;
let cfParseError = null;
if (!(await cfFile.exists())) {
  cfParseError = `missing ${rootPath}`;
} else {
  try {
    const rootCfg = JSON.parse(await cfFile.text());
    acct = typeof rootCfg.accountId === "string" ? rootCfg.accountId : "";
    buildMode = rootCfg.buildContext?.mode;
  } catch (e) {
    cfParseError = `unparsable JSON in ${rootPath}: ${e.message}`;
  }
}
if (expAccount === "") {
  F(`${L}: build account id`, `no account_id found for [env.${envName}] in wrangler.toml; cannot verify`);
} else if (cfParseError) {
  F(`${L}: build account id`, cfParseError);
} else if (isPlaceholderId(expAccount) || isPlaceholderId(acct)) {
  if (LIBRARY_SCOPE) P(`${L}: build account id`, `library scope: placeholder account id retained by design (toml ${expAccount || "<empty>"})`);
  else F(`${L}: build account id`, `placeholder account id (toml ${expAccount || "<empty>"}, artifact ${acct || "<empty>"}) - replace the placeholder with the real account id`);
} else if (acct !== expAccount) {
  F(`${L}: build account id`, `artifact account ${acct || "<missing>"}, wrangler.toml env.${envName} declares ${expAccount} - the deploy targets the wrong account`);
} else {
  P(`${L}: build account id`, `${acct} (buildContext.mode=${String(buildMode)})`);
}

// 6b. Artifact ATTRIBUTION. `cf deploy --dry-run` writes one shared path
// (workers/default) regardless of --mode, and this gate loops staging then
// production. With SKIP_CF_DRY_RUN=1 nothing regenerates it, so the second
// environment validates the first one's file and the failures surface as
// "wrong worker name"/"wrong database id" instead of the truth. Asserted here,
// not only under the account-match branch above, because a cross-environment
// artifact shares the account while differing in everything else.
if (!cfParseError) {
  if (buildMode !== envName) {
    F(`${L}: buildContext.mode`, `expected ${envName}, got ${String(buildMode)} - the artifact on disk was generated for a different environment; re-run this gate without SKIP_CF_DRY_RUN=1 so each environment's own dry-run is validated`);
  } else {
    P(`${L}: buildContext.mode`, buildMode);
  }
}

// 7. Durable Object namespace: without a lifecycle declaration the class is
//    never provisioned on a fresh environment. Asserted (not merely warned)
//    because cloudflare.config.ts declares the export in every branch, so a
//    missing declaration in the artifact means the branch dropped it.
//    Shape-tolerant on purpose: cf nests these under exports.lifecycle.durableObject
//    (array of {className} or a keyed map), while a hand-written wrangler block uses
//    flat exports.<name>. Reading only the flat shape made the PASS branch
//    unreachable against real cf output, i.e. a correctly declared DO still warned.
const exportEntries = wc.exports ?? {};
const lifecycleDo = exportEntries.lifecycle?.durableObject;
const declaredDoNames = new Set([
  ...Object.keys(exportEntries).filter((k) => k !== "lifecycle"),
  ...(Array.isArray(lifecycleDo)
    ? lifecycleDo.map((d) => (d && typeof d === "object" ? String(d.className ?? d.name ?? "") : String(d)))
    : lifecycleDo && typeof lifecycleDo === "object"
      ? Object.keys(lifecycleDo)
      : []),
]);
if (!declaredDoNames.has("PublishScheduler")) {
  F(`${L}: Durable Object migrations`, "no PublishScheduler lifecycle declaration in the artifact exports (checked flat exports.* and exports.lifecycle.durableObject). A fresh environment would never provision the class; declare exports: { PublishScheduler: exports.durableObject({ storage: \"sqlite\" }) } in cloudflare.config.ts env " + envName + ".");
} else {
  P(`${L}: Durable Object migrations`, "PublishScheduler declared in artifact exports");
}
CFEOF
}

run_cf_deploy_dry_run() {
  local env_name="$1"
  local out_file="$2"
  ( cd "$REPO_ROOT/apps/api" && bunx cf deploy --mode "$env_name" --dry-run ) >"$out_file" 2>&1
}

check_cf_resolved_artifact() {
  local env_name="$1"
  local deploy_script
  deploy_script="$(json_script "$API_PACKAGE_JSON" "deploy:${env_name}" || true)"

  # The artifact gate only governs cf deploys. If the script goes back to
  # `wrangler deploy --env <env>`, wrangler.toml is authoritative for triggers
  # and cron-sweeps.test.ts covers it.
  if [[ "$deploy_script" != *"cf deploy"* ]]; then
    if [[ "$deploy_script" == *"wrangler deploy"* ]]; then
      pass "cf resolved-artifact gate skipped for env ${env_name} (deploy uses wrangler.toml)"
    else
      fail "cf resolved-artifact gate for env ${env_name}" "cannot tell which tool deploys env ${env_name}: deploy:${env_name} is '${deploy_script:-<missing>}'"
    fi
    return
  fi

  if [ "$RUNTIME_OK" -eq 0 ]; then
    fail "cf deploy --mode ${env_name} resolved artifact" "bun unavailable; the resolved artifact cannot be parsed"
    return
  fi

  if [ "${SKIP_CF_DRY_RUN:-0}" = "1" ]; then
    if [ ! -f "$CF_OUTPUT_DIR/workers/default/worker.config.json" ]; then
      fail "cf deploy --mode ${env_name} resolved artifact" "SKIP_CF_DRY_RUN=1 but $CF_OUTPUT_DIR/workers/default/worker.config.json is absent: deploy config is NOT VERIFIED, and this gate fails closed rather than passing an unproven artifact"
      return
    fi
  else
    local dry_log build_status
    dry_log="$(mktemp)"
    run_cf_deploy_dry_run "$env_name" "$dry_log"
    build_status=$?
    if [ "$build_status" -ne 0 ]; then
      fail "cf deploy --mode ${env_name} --dry-run succeeds" "exit $build_status; last lines:
         $(tail -n 6 "$dry_log" | sed 's/^/         /' | tr '\n' ' ')"
      rm -f "$dry_log"
      return
    fi
    rm -f "$dry_log"
    pass "cf deploy --mode ${env_name} --dry-run succeeds"
  fi

  local report report_status
  report="$(RELEASE_SCOPE="$RELEASE_SCOPE" bun -e "$(cf_artifact_verdict_script)" "$WRANGLER_FILE" "$CF_OUTPUT_DIR" "$env_name" 2>&1)"
  report_status=$?

  if [ "$report_status" -ne 0 ] || [ -z "$report" ]; then
    fail "cf deploy --mode ${env_name} resolved artifact" "the artifact verifier itself did not run (exit $report_status): $(printf '%s' "$report" | tail -n 3 | tr '\n' ' ') - deployment config is UNVERIFIED"
    return
  fi

  while IFS='|' read -r v_status v_label v_detail; do
    [ -z "$v_status" ] && continue
    case "$v_status" in
      PASS) pass "$v_label" ;;
      WARN) warn "$v_label" "$v_detail" ;;
      *) fail "$v_label" "$v_detail" ;;
    esac
  done <<< "$report"
}

ROOT_PACKAGE_JSON="$REPO_ROOT/package.json"
CHANGELOG_FILE="$REPO_ROOT/CHANGELOG.md"
API_VERSION_FILE="$REPO_ROOT/apps/api/src/version.ts"
WRANGLER_FILE="$REPO_ROOT/apps/api/wrangler.toml"
API_PACKAGE_JSON="$REPO_ROOT/apps/api/package.json"
PRODUCTION_ENV="production"
# RELEASE_SCOPE=library checks a framework release (versions, CHANGELOG, wrangler
# environments) and skips hosting checks: the public repo keeps placeholder IDs
# and no deploy workflows by design. When RELEASE_SCOPE is unset the script
# auto-selects: hosted when deploy workflows are present, otherwise library
# (with a warning) so a clean clone is not permanently NO-GO.
RELEASE_SCOPE="${RELEASE_SCOPE:-}"
if [ -z "$RELEASE_SCOPE" ]; then
  if [ -f "$REPO_ROOT/.github/workflows/deploy-production.yml" ]; then
    RELEASE_SCOPE="hosted"
  else
    RELEASE_SCOPE="library"
    echo "[WARN] RELEASE_SCOPE unset and no deploy workflows present; using library scope (hosting checks skipped). Set RELEASE_SCOPE=hosted to force hosting checks."
  fi
fi

if [ ! -f "$ROOT_PACKAGE_JSON" ]; then
  fail "package.json exists" "missing file: package.json"
  echo
  echo "Release readiness: NO-GO"
  exit 1
fi

ROOT_VERSION="$(json_version "$ROOT_PACKAGE_JSON" || true)"
# R9 P1-16 (MAIN parity): an unreadable root version must fail loudly —
# locking every package against "" would vacuously pass.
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
# verified under $REPO_ROOT. R9 P1-16 (MAIN parity): a skipped/unreadable
# list must FAIL, never silently skip the gate.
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
  if [ "$RELEASE_SCOPE" != "library" ]; then
    PLACEHOLDER_MATCHES="$(grep -n -E "STAGING_DATABASE_ID|STAGING_KV_NAMESPACE_ID|PRODUCTION_DATABASE_ID|PRODUCTION_KV_NAMESPACE_ID" "$WRANGLER_FILE" || true)"
    if [ -z "$PLACEHOLDER_MATCHES" ]; then
      pass "wrangler.toml Cloudflare binding placeholders removed"
    else
      fail "wrangler.toml Cloudflare binding placeholders removed" "$PLACEHOLDER_MATCHES"
    fi
  fi

  if grep -q -E "^\[env\.${PRODUCTION_ENV}\]" "$WRANGLER_FILE"; then
    pass "wrangler.toml defines production environment: $PRODUCTION_ENV"
  else
    fail "wrangler.toml defines production environment: $PRODUCTION_ENV" "missing [env.${PRODUCTION_ENV}]"
  fi

  check_env_migrations_dir "staging"
  check_env_migrations_dir "$PRODUCTION_ENV"
else
  fail "apps/api/wrangler.toml exists" "missing file: apps/api/wrangler.toml"
fi

if [ -f "$API_PACKAGE_JSON" ]; then
  DEPLOY_PRODUCTION_SCRIPT="$(json_script "$API_PACKAGE_JSON" "deploy:production")"
  if [[ "$DEPLOY_PRODUCTION_SCRIPT" == *"--mode ${PRODUCTION_ENV}"* || "$DEPLOY_PRODUCTION_SCRIPT" == *"--env ${PRODUCTION_ENV}"* ]]; then
    pass "apps/api deploy:production targets env: $PRODUCTION_ENV"
  else
    fail "apps/api deploy:production targets env: $PRODUCTION_ENV" "got ${DEPLOY_PRODUCTION_SCRIPT:-<missing>}"
  fi
else
  fail "apps/api/package.json exists" "missing file: apps/api/package.json"
fi

# R7 P1 (SAAS parity): fail-closed committed-credential scan in every
# scope — including library, which is the scope publish-packages gates on.
check_secret_scan

if [ "$RELEASE_SCOPE" != "library" ]; then
  check_deploy_workflow_gate ".github/workflows/deploy-staging.yml" "deploy:staging"
  check_deploy_workflow_gate ".github/workflows/deploy-production.yml" "deploy:production"
fi


# Resolved-artifact gate (MAIN parity): assert the cf-resolved deployable
# config per env. Must run after deploy-script checks; fails closed when
# prerequisites are unavailable.
if [ "$RUNTIME_OK" -eq 1 ] && [ -f "$API_PACKAGE_JSON" ] && [ -f "$WRANGLER_FILE" ]; then
  for cf_env_name in staging production; do
    check_cf_resolved_artifact "$cf_env_name"
  done
else
  fail "cf deploy --mode resolved-artifact gate" "prerequisites unavailable (bun runtime and/or apps/api/package.json and/or apps/api/wrangler.toml): the deployable cron trigger set is UNVERIFIED"
fi

echo
if [ "$FAILURES" -eq 0 ]; then
  echo "Release readiness: GO"
  exit 0
fi

echo "Release readiness: NO-GO"
exit 1
