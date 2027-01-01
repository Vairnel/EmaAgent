import { log } from '@ema-agent/logging';
import {
  UsageRecordsRepo,
  type Database,
  type UsageRecordListFilter,
  type UsageRecordPageCursor,
} from '@ema-agent/storage';
import type { UsageRecord } from './types.js';

/** Append-only usage recorder and reader backed by data.db usage_records. */
export class UsageRecorder {
  private readonly repo: UsageRecordsRepo;

  constructor(db: Database) {
    this.repo = new UsageRecordsRepo(db);
  }

  /**
   * Persists one completed, failed, or cancelled model call usage record.
   * Write errors are logged as warnings and swallowed so usage persistence never turns a finished call into a failure.
   */
  record(record: UsageRecord): void {
    try {
      this.repo.record(record);
    } catch (error) {
      log({
        level: 'warn',
        module: 'usage',
        message: 'Failed to persist usage record.',
        error,
      });
    }
  }

  list(filter: UsageRecordListFilter = {}): {
    items: UsageRecord[];
    nextCursor: UsageRecordPageCursor | null;
  } {
    return this.repo.list(filter);
  }

  forTurn(turnId: string): UsageRecord[] {
    return this.repo.forTurn(turnId);
  }
}
