import { createApp } from './app'

const app = createApp()

export default app

// Export Durable Object classes
export { PublishScheduler } from '@/scheduling/publish-scheduler.do'

// Export queue consumer handler
export { handleQueue as queue } from '@/webhooks/queue-consumer'

// Backward-compatible type export for existing imports.
export type { Env } from './env'
