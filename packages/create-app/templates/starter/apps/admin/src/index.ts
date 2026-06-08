export function getAdminBootMessage(apiUrl = 'http://localhost:8787') {
  return `EdgeCMS starter admin ready for ${apiUrl}`
}

if (import.meta.main) {
  console.log(getAdminBootMessage(process.env.EDGE_CMS_URL))
}
