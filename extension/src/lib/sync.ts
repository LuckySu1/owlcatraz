import {
  decodeUserIdFromJwt,
  extractProgressedSkills,
  fetchLearnedLexemes,
  fetchUserProfile,
  readJwtCookie,
  type CourseInfo,
} from './duolingo';
import { enrichLexemes, type EnrichmentInput, type Storage } from './enrich';
import { getLanguageModule, isSupportedLanguage } from './lang/registry';
import { syncToAnki, type NoteData, type SyncResult } from './anki';
import { isLexeme, type Lexeme } from '../types';

export interface CurrentCourse {
  learningLanguage: string;
  fromLanguage: string;
}

export function extractCurrentCourse(profile: unknown): CurrentCourse | null {
  if (typeof profile !== 'object' || profile === null) return null;
  const cc = (profile as Record<string, unknown>)['currentCourse'];
  if (typeof cc !== 'object' || cc === null) return null;
  const rec = cc as Record<string, unknown>;
  const learning = rec['learningLanguage'];
  const from = rec['fromLanguage'];
  if (typeof learning !== 'string' || typeof from !== 'string') return null;
  return { learningLanguage: learning, fromLanguage: from };
}

export type SyncStep = 'auth' | 'profile' | 'fetch-lexemes' | 'enrich' | 'sync-anki' | 'audio';

export interface SyncProgress {
  step: SyncStep;
  current?: number;
  total?: number;
  message: string;
}

export interface SyncConfig {
  apiKey: string;
  deckName: string;
  skipAudio: boolean;
  language: string;
  cookies: typeof chrome.cookies;
  storage: Storage;
  fetchImpl: typeof fetch;
  ankiFetchImpl?: typeof fetch;
  audioFetchImpl?: typeof fetch;
  refreshLexemes?: boolean;
  ankiBatchSize?: number;
  onProgress?: (p: SyncProgress) => void;
}

export interface FullSyncResult {
  course: CourseInfo;
  lexemeCount: number;
  enrichmentCount: number;
  anki: SyncResult;
}

interface LexemeSnapshot {
  version: 1;
  userId: string;
  learningLanguage: string;
  fromLanguage: string;
  lexemes: Lexeme[];
  nextStartIndex: number | null;
  totalLexemes: number | null;
  complete: boolean;
  updatedAt: number;
}

export type SavedLexemeSnapshotStatus =
  | { kind: 'none'; count: 0; total: null; updatedAt: null }
  | { kind: 'partial'; count: number; total: number | null; updatedAt: number }
  | { kind: 'complete'; count: number; total: number; updatedAt: number };

export function lexemeSnapshotStorageKeys(course: CourseInfo): {
  completeKey: string;
  checkpointKey: string;
} {
  const suffix = [course.userId, course.learningLanguage, course.fromLanguage]
    .map(encodeURIComponent)
    .join(':');
  return {
    completeKey: `owlcatraz:lexemes:v1:complete:${suffix}`,
    checkpointKey: `owlcatraz:lexemes:v1:checkpoint:${suffix}`,
  };
}

function isLexemeSnapshot(value: unknown, course: CourseInfo): value is LexemeSnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v['version'] === 1 &&
    v['userId'] === course.userId &&
    v['learningLanguage'] === course.learningLanguage &&
    v['fromLanguage'] === course.fromLanguage &&
    Array.isArray(v['lexemes']) &&
    v['lexemes'].every(isLexeme) &&
    (v['nextStartIndex'] === null || typeof v['nextStartIndex'] === 'number') &&
    (v['totalLexemes'] === null || typeof v['totalLexemes'] === 'number') &&
    typeof v['complete'] === 'boolean' &&
    typeof v['updatedAt'] === 'number'
  );
}

export async function getSavedLexemeSnapshotStatus(
  storage: Storage,
  course: CourseInfo,
): Promise<SavedLexemeSnapshotStatus> {
  const keys = lexemeSnapshotStorageKeys(course);
  const stored = await storage.get([keys.checkpointKey, keys.completeKey]);
  const checkpoint = stored[keys.checkpointKey];
  if (isLexemeSnapshot(checkpoint, course) && !checkpoint.complete) {
    return {
      kind: 'partial',
      count: checkpoint.lexemes.length,
      total: checkpoint.totalLexemes,
      updatedAt: checkpoint.updatedAt,
    };
  }
  const complete = stored[keys.completeKey];
  if (isLexemeSnapshot(complete, course) && complete.complete) {
    return {
      kind: 'complete',
      count: complete.lexemes.length,
      total: complete.totalLexemes ?? complete.lexemes.length,
      updatedAt: complete.updatedAt,
    };
  }
  if (isLexemeSnapshot(checkpoint, course) && checkpoint.complete) {
    return {
      kind: 'complete',
      count: checkpoint.lexemes.length,
      total: checkpoint.totalLexemes ?? checkpoint.lexemes.length,
      updatedAt: checkpoint.updatedAt,
    };
  }
  return { kind: 'none', count: 0, total: null, updatedAt: null };
}

function emit(config: SyncConfig, progress: SyncProgress): void {
  config.onProgress?.(progress);
}

function newSnapshot(course: CourseInfo): LexemeSnapshot {
  return {
    version: 1,
    userId: course.userId,
    learningLanguage: course.learningLanguage,
    fromLanguage: course.fromLanguage,
    lexemes: [],
    nextStartIndex: 0,
    totalLexemes: null,
    complete: false,
    updatedAt: Date.now(),
  };
}

export async function runFullSync(config: SyncConfig): Promise<FullSyncResult> {
  const languageModule = getLanguageModule(config.language);
  emit(config, { step: 'auth', message: 'Reading Duolingo session…' });
  const jwt = await readJwtCookie(config.cookies);
  if (jwt === null) {
    throw new Error('Not logged in. Log in to Duolingo at duolingo.com first, then try again.');
  }

  emit(config, { step: 'profile', message: 'Looking up your Duolingo profile…' });
  const userId = decodeUserIdFromJwt(jwt);
  const profile = await fetchUserProfile({ jwt, userId, fetchImpl: config.fetchImpl });
  const current = extractCurrentCourse(profile);
  if (current === null) {
    throw new Error('Could not read your active Duolingo course from the profile response.');
  }
  if (current.learningLanguage !== config.language) {
    const configuredLabel = `${languageModule.displayName} (${config.language})`;
    const actualLabel = isSupportedLanguage(current.learningLanguage)
      ? `${getLanguageModule(current.learningLanguage).displayName} (${current.learningLanguage})`
      : current.learningLanguage;
    throw new Error(
      `Your active Duolingo course is ${actualLabel}, not ${configuredLabel}. Switch courses on duolingo.com and try again.`,
    );
  }

  const course: CourseInfo = {
    userId,
    fromLanguage: current.fromLanguage,
    learningLanguage: current.learningLanguage,
  };
  const keys = lexemeSnapshotStorageKeys(course);
  const stored = await config.storage.get([keys.checkpointKey, keys.completeKey]);
  let checkpoint: LexemeSnapshot | null = null;
  let cached: LexemeSnapshot | null = null;

  if (config.refreshLexemes !== true) {
    const pending = stored[keys.checkpointKey];
    if (isLexemeSnapshot(pending, course) && !pending.complete) {
      checkpoint = pending;
    } else {
      const completed = stored[keys.completeKey];
      if (isLexemeSnapshot(completed, course) && completed.complete) cached = completed;
      else if (isLexemeSnapshot(pending, course) && pending.complete) cached = pending;
    }
  }

  let lexemes: Lexeme[];
  if (cached !== null) {
    lexemes = [...cached.lexemes];
    emit(config, {
      step: 'fetch-lexemes',
      current: lexemes.length,
      total: lexemes.length,
      message: `Using saved Duolingo list (${String(lexemes.length)} words); word-list download skipped.`,
    });
  } else {
    checkpoint = checkpoint ?? newSnapshot(course);
    lexemes = [...checkpoint.lexemes];
    const startIndex = checkpoint.nextStartIndex ?? 0;
    await config.storage.set({
      [keys.checkpointKey]: {
        ...checkpoint,
        nextStartIndex: startIndex,
        complete: false,
        updatedAt: Date.now(),
      },
    });
    emit(config, {
      step: 'fetch-lexemes',
      current: lexemes.length,
      ...(checkpoint.totalLexemes !== null ? { total: checkpoint.totalLexemes } : {}),
      message:
        lexemes.length > 0
          ? `Resuming saved fetch at word ${String(startIndex + 1)}; ${String(lexemes.length)} words already saved.`
          : 'Fetching your learned words from Duolingo…',
    });

    let pageSeen = false;
    for await (const lexeme of fetchLearnedLexemes(course, jwt, extractProgressedSkills(profile), {
      fetchImpl: config.fetchImpl,
      startIndex,
      onPage: async (page) => {
        pageSeen = true;
        const total = page.pagination.totalLexemes;
        const nextCheckpoint: LexemeSnapshot = {
          version: 1,
          userId: course.userId,
          learningLanguage: course.learningLanguage,
          fromLanguage: course.fromLanguage,
          lexemes: [...lexemes],
          nextStartIndex: page.pagination.nextStartIndex,
          totalLexemes: total,
          complete: page.pagination.nextStartIndex === null,
          updatedAt: Date.now(),
        };
        checkpoint = nextCheckpoint;
        if (nextCheckpoint.complete) {
          await config.storage.set({
            [keys.completeKey]: nextCheckpoint,
            [keys.checkpointKey]: null,
          });
        } else {
          await config.storage.set({ [keys.checkpointKey]: nextCheckpoint });
        }
        emit(config, {
          step: 'fetch-lexemes',
          current: lexemes.length,
          ...(total > 0 ? { total } : {}),
          message: nextCheckpoint.complete
            ? `Saved complete Duolingo list: ${String(lexemes.length)} words.`
            : `Saved checkpoint: ${String(lexemes.length)} words; continuing pagination…`,
        });
      },
    })) {
      lexemes.push(lexeme);
    }
    if (!pageSeen || checkpoint === null || !checkpoint.complete) {
      throw new Error(
        'Duolingo word-list fetch stopped before the final page. The saved checkpoint is preserved; run Sync again to resume.',
      );
    }
  }

  const allNotes: NoteData[] = [];
  const aggregate: SyncResult = {
    added: 0,
    skipped: 0,
    updated: 0,
    audioStored: 0,
    audioFailed: 0,
    failed: [],
  };
  const enrichmentBatchSize = 100;
  const ankiFetch = config.ankiFetchImpl ?? config.fetchImpl;
  const audioFetch = config.audioFetchImpl ?? config.fetchImpl;

  if (lexemes.length === 0) {
    await syncToAnki([], {
      deckName: config.deckName,
      ...(config.language === 'fr' ? { modelName: 'Owlcatraz French' } : {}),
      fetchImpl: ankiFetch,
      skipAudio: true,
      batchSize: config.ankiBatchSize ?? 50,
    });
  }

  for (let offset = 0; offset < lexemes.length; offset += enrichmentBatchSize) {
    const batch = lexemes.slice(offset, offset + enrichmentBatchSize);
    const inputs: EnrichmentInput[] = batch.map((lexeme) => ({
      lexeme,
      morphology: languageModule.inferMorphology(lexeme),
    }));
    emit(config, {
      step: 'enrich',
      current: offset,
      total: lexemes.length,
      message: `Preparing DeepSeek batch ${String(Math.floor(offset / enrichmentBatchSize) + 1)}…`,
    });
    const enrichments = await enrichLexemes(inputs, {
      apiKey: config.apiKey,
      languageModule,
      storage: config.storage,
      fetchImpl: config.fetchImpl,
      onProgress: (enriched, pendingTotal) =>
        emit(config, {
          step: 'enrich',
          current: offset + Math.min(enriched, pendingTotal),
          total: lexemes.length,
          message: `DeepSeek batch ${String(Math.floor(offset / enrichmentBatchSize) + 1)}: ${String(enriched)} / ${String(pendingTotal)} uncached words processed.`,
        }),
    });
    const batchNotes: NoteData[] = batch.map((lexeme, index) => {
      const enrichment = enrichments[index];
      if (!enrichment) {
        throw new Error(
          `runFullSync: missing enrichment for "${lexeme.text}" at index ${String(offset + index)}`,
        );
      }
      return { lexeme, enrichment, language: course.learningLanguage };
    });
    allNotes.push(...batchNotes);
    emit(config, {
      step: 'enrich',
      current: offset + batchNotes.length,
      total: lexemes.length,
      message: `DeepSeek batch ${String(Math.floor(offset / enrichmentBatchSize) + 1)} cached.`,
    });

    const textResult = await syncToAnki(batchNotes, {
      deckName: config.deckName,
      ...(config.language === 'fr' ? { modelName: 'Owlcatraz French' } : {}),
      fetchImpl: ankiFetch,
      audioFetchImpl: audioFetch,
      skipAudio: true,
      deferAudio: true,
      batchSize: config.ankiBatchSize ?? 50,
      onProgress: (current, total, message) =>
        emit(config, {
          step: 'sync-anki',
          current: offset + Math.min(current, total),
          total: lexemes.length,
          message: `Text batch ${String(Math.floor(offset / enrichmentBatchSize) + 1)}: ${message}`,
        }),
    });
    aggregate.added += textResult.added;
    aggregate.updated += textResult.updated;
    aggregate.skipped += textResult.skipped;
    aggregate.failed.push(...textResult.failed);
  }

  if (!config.skipAudio && allNotes.length > 0) {
    const audioResult = await syncToAnki(allNotes, {
      deckName: config.deckName,
      ...(config.language === 'fr' ? { modelName: 'Owlcatraz French' } : {}),
      fetchImpl: ankiFetch,
      audioFetchImpl: audioFetch,
      skipAudio: false,
      audioConcurrency: 3,
      batchSize: config.ankiBatchSize ?? 50,
      onProgress: () => {},
      onAudioProgress: (current, total, message) =>
        emit(config, { step: 'audio', current, total, message }),
    });
    aggregate.audioStored += audioResult.audioStored;
    aggregate.audioFailed += audioResult.audioFailed;
    aggregate.failed.push(...audioResult.failed);
  }

  emit(config, {
    step: 'sync-anki',
    current: lexemes.length,
    total: lexemes.length,
    message: `Text sync finished: ${String(aggregate.added)} added, ${String(aggregate.updated)} updated, ${String(aggregate.skipped)} current.`,
  });
  return {
    course,
    lexemeCount: lexemes.length,
    enrichmentCount: allNotes.length,
    anki: aggregate,
  };
}
