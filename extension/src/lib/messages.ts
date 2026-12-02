import type { Settings } from './settings';
import type { FullSyncResult, SyncProgress } from './sync';

export interface StartSyncMessage {
  type: 'startSync';
  settings: Settings;
  language: string;
  refreshLexemes?: boolean;
}

export interface GetStatusMessage {
  type: 'getStatus';
}

export type PopupMessage = StartSyncMessage | GetStatusMessage;

export interface ProgressMessage {
  type: 'progress';
  progress: SyncProgress;
}

export interface SyncResultMessage {
  type: 'syncResult';
  result: FullSyncResult;
}

export interface SyncErrorMessage {
  type: 'syncError';
  error: string;
}

export interface SyncJobSnapshot {
  id: string;
  status: 'running' | 'complete' | 'failed';
  language: string;
  refreshLexemes?: boolean;
  progress: SyncProgress | null;
  error: string | null;
  updatedAt: number;
  result?: FullSyncResult;
}

export interface StatusMessage {
  type: 'status';
  loggedIn: boolean;
  userId: string | null;
  courseLanguage: string | null;
  fromLanguage: string | null;
  error: string | null;
  syncJob?: SyncJobSnapshot | null;
}

export type SWMessage = ProgressMessage | SyncResultMessage | SyncErrorMessage | StatusMessage;

export interface StartSyncAck {
  accepted: boolean;
}
