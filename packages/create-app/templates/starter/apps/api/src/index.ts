export function createEdgeCmsApi() {
  return {
    name: 'edgecms-starter-api',
    routes: ['/health', '/public/:tenantSlug/:collectionSlug'],
  }
}

if (import.meta.main) {
  const api = createEdgeCmsApi()
  console.log(`${api.name} ready`)
  console.log(`Routes: ${api.routes.join(', ')}`)
}
