import type { PluginHook, PluginHookContext } from './plugin-hooks'

type HookName = 'beforeCommand' | 'afterCommand' | 'beforeAiCommand'

class PluginRegistry {
  private hooks = new Map<HookName, PluginHook[]>()

  register(hook: HookName, handler: PluginHook) {
    const handlers = this.hooks.get(hook) ?? []
    handlers.push(handler)
    this.hooks.set(hook, handlers)
  }

  async execute(hook: HookName, ctx: PluginHookContext) {
    const handlers = this.hooks.get(hook) ?? []
    for (const handler of handlers) {
      await handler(Object.freeze({ ...ctx }))
    }
  }

  clear() {
    this.hooks.clear()
  }
}

export const pluginRegistry = new PluginRegistry()
