import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  buildLinkRelationCommand,
  buildUnlinkRelationCommand,
} from '@/features/commands/command-builder'
import { useExecuteCommand } from '@/features/commands/use-execute-command'
import { edenGet } from '@/lib/eden-client'
import { currentTenantQueryKey } from '@/lib/tenant-query-key'
import { entriesKeys } from './entries-api'

/**
 * Query key factory for relations (tenant-scoped).
 * `all` is a getter so the active tenant is read at call time, not module load.
 */
export const relationsKeys = {
  get all() {
    return currentTenantQueryKey('relations')
  },
  byEntry: (entryId: string) => [...relationsKeys.all, entryId],
  byEntryAndField: (entryId: string, fieldName: string) =>
    [...relationsKeys.all, entryId, fieldName],
}

export type RelationType = 'one-to-one' | 'one-to-many' | 'many-to-many'

export type Relation = {
  id: string
  sourceEntryId: string
  targetEntryId: string
  sourceCollectionId: string
  targetCollectionId: string
  relationType: RelationType
  fieldName: string
  sortOrder: number
  createdAt: string
  updatedAt: string
}

type LinkRelationInput = {
  sourceEntryId: string
  targetEntryId: string
  sourceCollectionId: string
  targetCollectionId: string
  relationType: RelationType
  fieldName: string
  sortOrder?: number
}

type UnlinkRelationInput = {
  sourceEntryId: string
  targetEntryId: string
  fieldName: string
}

export function useEntryRelations(entryId: string, fieldName?: string) {
  return useQuery({
    queryKey: fieldName
      ? relationsKeys.byEntryAndField(entryId, fieldName)
      : relationsKeys.byEntry(entryId),
    queryFn: async ({ signal }) => {
      const queryParams = new URLSearchParams()
      if (fieldName) queryParams.set('fieldName', fieldName)

      return edenGet<Relation[]>(`/admin/relations/${encodeURIComponent(entryId)}?${queryParams.toString()}`, { signal })
    },
    enabled: !!entryId,
  })
}

export function useLinkRelation() {
  const queryClient = useQueryClient()
  const executeCommand = useExecuteCommand()

  return useMutation({
    mutationFn: async (input: LinkRelationInput) => {
      const command = buildLinkRelationCommand({
        sourceEntryId: input.sourceEntryId,
        targetEntryId: input.targetEntryId,
        sourceCollectionId: input.sourceCollectionId,
        targetCollectionId: input.targetCollectionId,
        relationType: input.relationType,
        fieldName: input.fieldName,
        sortOrder: input.sortOrder,
      })

      const result = await executeCommand.mutateAsync(command)
      // R8 P2: offline-queued results carry no data payload; fall back to
      // the input identity so onSuccess invalidation targets the source
      // entry instead of crashing on undefined.sourceEntryId.
      return (result.data as Relation | undefined) ??
        ({ sourceEntryId: input.sourceEntryId } as Relation)
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: relationsKeys.byEntry(data.sourceEntryId) })
      queryClient.invalidateQueries({ queryKey: entriesKeys.detail(data.sourceEntryId) })
    },
  })
}

export function useUnlinkRelation() {
  const queryClient = useQueryClient()
  const executeCommand = useExecuteCommand()

  return useMutation({
    mutationFn: async (input: UnlinkRelationInput) => {
      const command = buildUnlinkRelationCommand(
        input.sourceEntryId,
        input.targetEntryId,
        input.fieldName
      )

      await executeCommand.mutateAsync(command)
      return input
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: relationsKeys.byEntry(data.sourceEntryId) })
      queryClient.invalidateQueries({ queryKey: entriesKeys.detail(data.sourceEntryId) })
    },
  })
}
