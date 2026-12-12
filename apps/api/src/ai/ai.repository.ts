import type { Database } from '@/database/db'
import { buildContextPackFromDb } from './context/context-builder'

export const aiRepository = {
  async buildContextPack(
    db: Database,
    params: { collectionSlug?: string; tenantId?: string; locale: string }
  ) {
    return buildContextPackFromDb({
      db,
      collectionSlug: params.collectionSlug,
      commandSchemasOnly: true,
      tenantId: params.tenantId,
      locale: params.locale,
    })
  },
}
