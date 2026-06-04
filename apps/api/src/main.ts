import { createApp } from './app'
import { handleQueue } from '@/webhooks/queue-consumer'

const app = createApp()
const worker = Object.assign(app, { queue: handleQueue })

export default worker

// Export Durable Object classes
export { PublishScheduler } from '@/scheduling/publish-scheduler.do'

// Export queue consumer handler
export { handleQueue as queue } from '@/webhooks/queue-consumer'

// Backward-compatible type export for existing imports.
export type { Env } from './env'
