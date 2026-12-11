/**
 * Lazy `triggerSync` for feature modules outside the sync feature.
 *
 * Statically importing `./sync-scheduler` pulls the whole Dexie stack
 * (local-db -> storage-vendor) into every importing feature chunk
 * (collections form, webhook form, tenant form, command execution, display
 * settings), so opening any of those pages paid for IndexedDB before
 * interacting. This leaf module has no static sync imports: the scheduler
 * loads on first trigger and Rollup keeps it in the sync chunk graph
 * (W4-05R F3 parity). Sync-internal callers keep the direct import.
 */
export async function triggerSyncLazy(): Promise<void> {
  const { triggerSync } = await import('./sync-scheduler')
  await triggerSync()
}
