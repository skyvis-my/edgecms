
export type CommandType =
  | 'createEntry'
  | 'updateEntry'
  | 'deleteEntry'
  | 'bulkUpdate'
  | 'updateSingleton'
  | 'linkRelation'
  | 'unlinkRelation'
  | 'publishNow'
  | 'unpublishNow'
  | 'schedulePublish'
  | 'scheduleUnpublish'
  | 'cancelSchedule'
  | 'transaction'

export type CommandActor = {
  source: 'admin' | 'ai' | 'sync' | 'scheduler'
}

function adminActor(): CommandActor {
  return { source: 'admin' }
}

export type CommandEnvelope = {
  type: CommandType
  payload: Record<string, unknown>
  actor: CommandActor
  optimisticVersion?: number
  transactionId?: string
  dryRun?: boolean
  previewReceipt?: string
  idempotencyKey?: string
  timestamp: string
}

export function buildCreateEntryCommand(
  collectionId: string,
  data: Record<string, unknown>,
  slug?: string,
  status?: string
): CommandEnvelope {
  return {
    type: 'createEntry',
    payload: {
      collectionId,
      data,
      slug,
      status,
    },
    actor: adminActor(),
    timestamp: new Date().toISOString(),
  }
}

export function buildUpdateEntryCommand(
  entryId: string,
  data?: Record<string, unknown>,
  slug?: string,
  status?: string,
  optimisticVersion?: number
): CommandEnvelope {
  return {
    type: 'updateEntry',
    payload: {
      entryId,
      data,
      slug,
      status,
    },
    actor: adminActor(),
    optimisticVersion,
    timestamp: new Date().toISOString(),
  }
}

export function buildDeleteEntryCommand(entryId: string): CommandEnvelope {
  return {
    type: 'deleteEntry',
    payload: {
      entryId,
    },
    actor: adminActor(),
    timestamp: new Date().toISOString(),
  }
}

export function buildLinkRelationCommand(params: {
  sourceEntryId: string
  targetEntryId: string
  sourceCollectionId: string
  targetCollectionId: string
  relationType: string
  fieldName: string
  sortOrder?: number
}): CommandEnvelope {
  return {
    type: 'linkRelation',
    payload: {
      sourceEntryId: params.sourceEntryId,
      targetEntryId: params.targetEntryId,
      sourceCollectionId: params.sourceCollectionId,
      targetCollectionId: params.targetCollectionId,
      relationType: params.relationType,
      fieldName: params.fieldName,
      sortOrder: params.sortOrder,
    },
    actor: adminActor(),
    timestamp: new Date().toISOString(),
  }
}

export function buildUnlinkRelationCommand(
  sourceEntryId: string,
  targetEntryId: string,
  fieldName: string
): CommandEnvelope {
  return {
    type: 'unlinkRelation',
    payload: {
      sourceEntryId,
      targetEntryId,
      fieldName,
    },
    actor: adminActor(),
    timestamp: new Date().toISOString(),
  }
}

export function buildPublishNowCommand(entryId: string): CommandEnvelope {
  return {
    type: 'publishNow',
    payload: {
      entryId,
    },
    actor: adminActor(),
    timestamp: new Date().toISOString(),
  }
}

export function buildUnpublishNowCommand(entryId: string): CommandEnvelope {
  return {
    type: 'unpublishNow',
    payload: {
      entryId,
    },
    actor: adminActor(),
    timestamp: new Date().toISOString(),
  }
}

export function buildSchedulePublishCommand(entryId: string, publishAt: string): CommandEnvelope {
  return {
    type: 'schedulePublish',
    payload: {
      entryId,
      publishAt,
    },
    actor: adminActor(),
    timestamp: new Date().toISOString(),
  }
}

export function buildScheduleUnpublishCommand(
  entryId: string,
  unpublishAt: string
): CommandEnvelope {
  return {
    type: 'scheduleUnpublish',
    payload: {
      entryId,
      unpublishAt,
    },
    actor: adminActor(),
    timestamp: new Date().toISOString(),
  }
}

export function buildCancelScheduleCommand(entryId: string): CommandEnvelope {
  return {
    type: 'cancelSchedule',
    payload: {
      entryId,
    },
    actor: adminActor(),
    timestamp: new Date().toISOString(),
  }
}
