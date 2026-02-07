export type PluginHookContext = {
  requestId: string
  pathname: string
  method: string
}

export type PluginHook = (ctx: PluginHookContext) => void | Promise<void>
