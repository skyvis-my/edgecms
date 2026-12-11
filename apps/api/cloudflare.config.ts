import { bindings, defineConfig, exports, triggers } from "cf/config";

/**
 * Wrangler environments are selected through ctx.mode and the cf --mode flag.
 * @see https://developers.cloudflare.com/workers/wrangler/environments/
 */

/**
 * Recovery-sweep cron triggers.
 *
 * `cf deploy` REPLACES the trigger set declared here; it does not merge
 * `[env.X.triggers]` from wrangler.toml. A schedule that is missing from this
 * array is missing from the deployed Worker even though wrangler.toml still
 * advertises it, so wrangler.toml alone cannot keep `handleScheduled` alive.
 * Every branch below must therefore carry these schedules.
 *
 * Keep in sync with:
 *   - `CRON_SWEEPS` in src/runtime/cron-sweeps.ts (dispatch plan; an
 *     unrecognised cron falls back to running every sweep)
 *   - `[env.staging.triggers]` / `[env.production.triggers]` in wrangler.toml
 *     (still authoritative for `bunx wrangler --env <x>` migrations/rollback)
 *
 * scripts/check-release-readiness.sh asserts these land in the RESOLVED
 * `.cloudflare/output/v0/workers/default/worker.config.json`, not in this text.
 */
const CRON_SCHEDULES = [
	"*/5 * * * *", // schedule intents + webhook outbox relay
	"*/15 * * * *", // soft-deleted asset GC + expired AI import purge
	"*/30 * * * *", // cache-tag sweep + light retention prune
	"7 3 * * *", // daily retention prune, drained to convergence (03:07, clear of the minute-0 sweeps)
] as const;

/**
 * Queue consumer + cron triggers, built identically for every environment.
 *
 * `deadLetterQueue` mirrors wrangler.toml's `dead_letter_queue` per
 * environment. cf replaces rather than merges triggers, so omitting it here
 * shipped cf deploys with no DLQ on the consumer and exhausted webhook
 * messages vanished instead of landing in the DLQ. The named queues must
 * exist on the account ("edgecms-webhook-dlq[-<env>]"); the release gate
 * asserts the resolved artifact carries the same DLQ name as wrangler.toml.
 */
function buildTriggers(queueName: string, deadLetterQueue: string) {
	return [
		triggers.queue({
			maxBatchSize: 10,
			maxBatchTimeout: 5,
			maxRetries: 5,
			name: queueName,
			deadLetterQueue,
		}),
		...CRON_SCHEDULES.map((schedule) => triggers.scheduled({ schedule })),
	];
}

/**
 * Plain-text vars mirror wrangler.toml's `[vars]` / `[env.X.vars]`. cf does
 * not merge wrangler vars, so without ENVIRONMENT here a cf deploy ships
 * with no environment marker: dev-detection fails closed and the webhook
 * destination policy treats the worker as undeclared-environment.
 */
function buildEnvBase(environment: string) {
	return {
		ENVIRONMENT: bindings.text(environment),
		SIGNUP_POLICY: bindings.text("invite-only"),
	};
}

/**
 * Durable Object class lifecycle declaration. wrangler.toml declares the
 * class via `[[migrations]] new_sqlite_classes = ["PublishScheduler"]`;
 * cf has no migrations concept, so the class must be declared as an export
 * or the PUBLISH_SCHEDULER binding cannot resolve its namespace.
 */
const PUBLISH_SCHEDULER_EXPORTS = {
	PublishScheduler: exports.durableObject({ storage: "sqlite" }),
};

export default defineConfig((ctx) => {
	switch (ctx.mode) {
		case "staging": {
			return {
				accountId: "ce90920ba9d910fcad13943cf0c062fb",
				worker: {
					name: "edgecms-api-staging",
					compatibilityDate: "2025-06-02",
					compatibilityFlags: [
						"nodejs_compat",
					],
					entrypoint: "dist/worker.js",
					exports: PUBLISH_SCHEDULER_EXPORTS,
					assets: {
						notFoundHandling: "single-page-application",
						runWorkerFirst: [
							"/api",
							"/api/*",
						],
					},
					triggers: buildTriggers("edgecms-webhook-queue-staging", "edgecms-webhook-dlq-staging"),
					env: {
						...buildEnvBase("staging"),
						DB: bindings.d1({
							name: "edgecms-db-staging",
							id: "0c56034e-97bf-4695-9244-16ab9bb6c5bd",
						}),
						CACHE: bindings.kv({
							id: "931c4b113a354550b165bd3cf30c863c",
						}),
						MEDIA: bindings.r2({
							name: "edgecms-media-staging",
						}),
						ASSET_VECTORS: bindings.vectorize({
							name: "edgecms-assets-vectors-staging",
						}),
						WEBHOOK_QUEUE: bindings.queue({
							name: "edgecms-webhook-queue-staging",
						}),
						PUBLISH_SCHEDULER: bindings.durableObject({
							worker: "edgecms-api-staging",
							exportName: "PublishScheduler",
						}),
						ASSETS: bindings.assets(),
					},
					/**
					 * TODO(@cloudflare): cf migrate: The options `migrations_dir` at `env.staging.d1_databases.0` require manual migration.
					 */
				},
			};
		}
		case "production": {
			return {
				accountId: "4d2ebaa1400c22bbc9d6ac132a982ace",
				worker: {
					name: "edgecms-api-production",
					compatibilityDate: "2025-06-02",
					compatibilityFlags: [
						"nodejs_compat",
					],
					entrypoint: "dist/worker.js",
					exports: PUBLISH_SCHEDULER_EXPORTS,
					assets: {
						notFoundHandling: "single-page-application",
						runWorkerFirst: [
							"/api",
							"/api/*",
						],
					},
					triggers: buildTriggers("edgecms-webhook-queue-production", "edgecms-webhook-dlq-production"),
					env: {
						...buildEnvBase("production"),
						DB: bindings.d1({
							name: "edgecms-db-production",
							id: "6f838a8d-0446-4fbc-b45c-cdfdc9cfed4a",
						}),
						CACHE: bindings.kv({
							id: "c97c38dcdfd14df89da8fa98473d2c68",
						}),
						MEDIA: bindings.r2({
							name: "edgecms-media-production",
						}),
						ASSET_VECTORS: bindings.vectorize({
							name: "edgecms-assets-vectors-production",
						}),
						WEBHOOK_QUEUE: bindings.queue({
							name: "edgecms-webhook-queue-production",
						}),
						PUBLISH_SCHEDULER: bindings.durableObject({
							worker: "edgecms-api-production",
							exportName: "PublishScheduler",
						}),
						ASSETS: bindings.assets(),
					},
					/**
					 * TODO(@cloudflare): cf migrate: The options `migrations_dir` at `env.production.d1_databases.0` require manual migration.
					 */
				},
			};
		}
		default: {
			return {
				worker: {
					name: "edgecms-api",
					compatibilityDate: "2025-06-02",
					compatibilityFlags: [
						"nodejs_compat",
					],
					entrypoint: "dist/worker.js",
					exports: PUBLISH_SCHEDULER_EXPORTS,
					assets: {
						notFoundHandling: "single-page-application",
						runWorkerFirst: [
							"/api",
							"/api/*",
						],
					},
					// NOTE: wrangler.toml's ROOT section declares no [triggers] crons, so
					// this branch is deliberately a superset of it (staging and
					// production declare all four). `cf deploy` with no --mode resolves
					// here, and the placeholder binding IDs below mean that path is
					// local/emulator use only; carrying the crons keeps scheduled-event
					// behaviour exercisable against the same code path that ships.
					triggers: buildTriggers("edgecms-webhook-queue", "edgecms-webhook-dlq"),
					env: {
						...buildEnvBase("development"),
						DB: bindings.d1({
							name: "edgecms-db",
							id: "LOCAL_DATABASE_ID",
						}),
						CACHE: bindings.kv({
							id: "LOCAL_KV_NAMESPACE_ID",
						}),
						MEDIA: bindings.r2({
							name: "edgecms-media",
						}),
						ASSET_VECTORS: bindings.vectorize({
							name: "edgecms-assets-vectors",
						}),
						WEBHOOK_QUEUE: bindings.queue({
							name: "edgecms-webhook-queue",
						}),
						PUBLISH_SCHEDULER: bindings.durableObject({
							worker: "edgecms-api",
							exportName: "PublishScheduler",
						}),
						ASSETS: bindings.assets(),
					},
					/**
					 * TODO(@cloudflare): cf migrate: The options `migrations_dir` at `d1_databases.0` require manual migration.
					 */
				},
			};
		}
	}
});
