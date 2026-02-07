import type { Database } from '@/database/db'
import { buildContextPackFromDb } from './context/context-builder'

export const aiRepository = {
  async buildContextPack(
    db: Database,
    params: { collectionSlug?: string; entryId?: string; locale: string }
  ) {
    return buildContextPackFromDb({
      db,
      collectionSlug: params.collectionSlug,
      entryId: params.entryId,
      locale: params.locale,
    })
  },
}
