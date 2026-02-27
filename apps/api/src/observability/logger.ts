type LogLevel = 'info' | 'warn' | 'error'

function formatLog(level: LogLevel, message: string, context?: Record<string, unknown>) {
  const entry: Record<string, unknown> = {
    level,
    message,
    timestamp: new Date().toISOString(),
    ...context,
  }
  return JSON.stringify(entry)
}

export const logger = {
  info(message: string, context?: Record<string, unknown>) {
    console.log(formatLog('info', message, context))
  },
  warn(message: string, context?: Record<string, unknown>) {
    console.warn(formatLog('warn', message, context))
  },
  error(message: string, context?: Record<string, unknown>) {
    console.error(formatLog('error', message, context))
  },
}
