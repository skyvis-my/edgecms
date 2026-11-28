export type CacheSource = 'memory' | 'kv' | 'origin'
export type CacheStatus = 'HIT' | 'MISS' | 'STALE'

export class CacheMetadataTracker {
  private status: CacheStatus = 'MISS'
  private source: CacheSource = 'origin'
  private readonly startMs = Date.now()

  recordHit(source: 'memory' | 'kv'): void {
    this.status = 'HIT'
    this.source = source
  }

  recordStale(source: 'memory' | 'kv' = 'kv'): void {
    this.status = 'STALE'
    this.source = source
  }

  // Observability accessor: mirrors the initial MISS/origin state for callers that
  // resolve content without a cache read.
  // fallow-ignore-next-line unused-class-member
  recordMiss(): void {
    this.status = 'MISS'
    this.source = 'origin'
  }

  getStatus(): CacheStatus {
    return this.status
  }

  // Debug-header/metrics accessor paired with getStatus(); toHeaders() exposes the same
  // value but consumers may need it typed.
  // fallow-ignore-next-line unused-class-member
  getSource(): CacheSource {
    return this.source
  }

  toHeaders(): Record<string, string> {
    return {
      'X-Cache-Status': this.status,
      'X-Cache-Source': this.source,
      'X-Response-Time': `${Date.now() - this.startMs}ms`,
      'x-edgecms-cache': this.status.toLowerCase(),
    }
  }
}
