/**
 * Hard cap on user prompt size fed to the model.
 *
 * Prompts are instructions, not documents: collection/entry context is
 * loaded separately by the context pack with its own budgets. Without a
 * cap, an authenticated caller could send a multi-megabyte "prompt" JSON
 * field straight into token billing and model latency. The cap is enforced
 * at the single choke point (`generateCommands` in ai.service, which every
 * REST/MCP/workflow path funnels through) and mirrored in the controller
 * body schemas so oversized requests fail at the edge with 422.
 *
 * Kept in its own module so controller schema tests that stub ai.service
 * still see the real constant.
 */
export const MAX_AI_PROMPT_CHARS = 32_000
