import { bindings, defineConfig, exports, triggers } from "cf/config";

/**
 * Fork cf parity with the main repo (see edgecms apps/api/cloudflare.config.ts):
 * cf replaces rather than merges wrangler.toml, so ENVIRONMENT vars,
 * the queue dead-letter queue, and the PublishScheduler Durable Object
 * lifecycle export must be declared here or cf deploys silently lose them.
 * DLQ names mirror wrangler.toml's dead_letter_queue per environment.
 */
const PUBLISH_SCHEDULER_EXPORTS = {
	PublishScheduler: exports.durableObject({ storage: "sqlite" }),
};




export default defineConfig((ctx) => {
	switch (ctx.mode) {
		case "staging": {
			return {
				accountId: "STAGING_CLOUDFLARE_ACCOUNT_ID",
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
					triggers: [
						triggers.queue({
							maxBatchSize: 10,
							maxBatchTimeout: 5,
							maxRetries: 5,
							maxConcurrency: 10, // PE-280: mirror wrangler.toml max_concurrency
							name: "edgecms-webhook-queue-staging",
							deadLetterQueue: "edgecms-webhook-dlq-staging",
							}),
							// DLQ consumer (same Worker): persists platform-routed exhausted messages
							// to dead_deliveries for admin redrive (dead-letter-consumer.ts). No
							// deadLetterQueue of its own — a DLQ-of-DLQ would loop (MAIN parity).
							triggers.queue({
								maxBatchSize: 10,
								maxBatchTimeout: 5,
								maxRetries: 5,
								maxConcurrency: 5, // PE-280: mirror wrangler.toml max_concurrency
								name: "edgecms-webhook-dlq-staging",
							}),
						// CMS sweeps (intent/outbox/media-GC/cache-tags/retention/AI purge)
						// delegate to scheduler/worker.scheduled from main.ts.
						triggers.scheduled({ schedule: "*/5 * * * *" }),
					],
					env: {
						ENVIRONMENT: bindings.text("staging"),
						DB: bindings.d1({
							name: "edgecms-db-staging",
							id: "STAGING_DATABASE_ID",
						}),
						CACHE: bindings.kv({
							id: "STAGING_KV_NAMESPACE_ID",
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
				},
			};
		}
		case "production": {
			return {
				accountId: "PRODUCTION_CLOUDFLARE_ACCOUNT_ID",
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
					triggers: [
						triggers.queue({
							maxBatchSize: 10,
							maxBatchTimeout: 5,
							maxRetries: 5,
							maxConcurrency: 10, // PE-280: mirror wrangler.toml max_concurrency
							name: "edgecms-webhook-queue-production",
							deadLetterQueue: "edgecms-webhook-dlq-production",
							}),
							// DLQ consumer (same Worker): persists platform-routed exhausted messages
							// to dead_deliveries for admin redrive (dead-letter-consumer.ts). No
							// deadLetterQueue of its own — a DLQ-of-DLQ would loop (MAIN parity).
							triggers.queue({
								maxBatchSize: 10,
								maxBatchTimeout: 5,
								maxRetries: 5,
								maxConcurrency: 5, // PE-280: mirror wrangler.toml max_concurrency
								name: "edgecms-webhook-dlq-production",
							}),
						triggers.scheduled({ schedule: "*/5 * * * *" }),
					],
					env: {
						ENVIRONMENT: bindings.text("production"),
						DB: bindings.d1({
							name: "edgecms-db-production",
							id: "PRODUCTION_DATABASE_ID",
						}),
						CACHE: bindings.kv({
							id: "PRODUCTION_KV_NAMESPACE_ID",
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
					triggers: [
						triggers.queue({
							maxBatchSize: 10,
							maxBatchTimeout: 5,
							maxRetries: 5,
							maxConcurrency: 10, // PE-280: mirror wrangler.toml max_concurrency
							name: "edgecms-webhook-queue",
							deadLetterQueue: "edgecms-webhook-dlq",
							}),
							// DLQ consumer (same Worker): persists platform-routed exhausted messages
							// to dead_deliveries for admin redrive (dead-letter-consumer.ts). No
							// deadLetterQueue of its own — a DLQ-of-DLQ would loop (MAIN parity).
							triggers.queue({
								maxBatchSize: 10,
								maxBatchTimeout: 5,
								maxRetries: 5,
								maxConcurrency: 5, // PE-280: mirror wrangler.toml max_concurrency
								name: "edgecms-webhook-dlq",
							}),
						triggers.scheduled({ schedule: "*/5 * * * *" }),
					],
					env: {
						// R28 P2 (A25): fail-closed default — a generated app must not boot in
// signup-opening 'development' mode unless a dev script opts in.
ENVIRONMENT: bindings.text("production"),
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
				},
			};
		}
	}
});
