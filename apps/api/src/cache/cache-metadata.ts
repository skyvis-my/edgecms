export type CacheSource = 'memory' | 'kv' | 'origin'

export class CacheMetadataTracker {
  private status: 'HIT' | 'MISS' = 'MISS'
  private source: CacheSource = 'origin'
  private readonly startMs = Date.now()

  recordHit(source: 'memory' | 'kv'): void {
    this.status = 'HIT'
    this.source = source
  }

  toHeaders(): Record<string, string> {
    return {
      'X-Cache-Status': this.status,
      'X-Cache-Source': this.source,
      'X-Response-Time': `${Date.now() - this.startMs}ms`,
    }
  }
}
