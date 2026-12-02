import type { Storage } from './enrich';

export const ANKI_BATCH_SIZES = [25, 50, 100, 200] as const;
export type AnkiBatchSize = (typeof ANKI_BATCH_SIZES)[number];

export interface Settings {
  apiKey: string;
  deckNames: Record<string, string>;
  skipAudio: boolean;
  ankiBatchSize: AnkiBatchSize;
}

export const DEFAULT_SETTINGS: Settings = {
  apiKey: '',
  deckNames: {},
  skipAudio: false,
  ankiBatchSize: 50,
};

const KEY_API_KEY = 'settings:apiKey';
const KEY_DECKS = 'settings:decks';
const KEY_LEGACY_DECK_NAME = 'settings:deckName';
const KEY_SKIP_AUDIO = 'settings:skipAudio';
const KEY_ANKI_BATCH_SIZE = 'settings:ankiBatchSize';

const STORAGE_KEYS = [
  KEY_API_KEY,
  KEY_DECKS,
  KEY_LEGACY_DECK_NAME,
  KEY_SKIP_AUDIO,
  KEY_ANKI_BATCH_SIZE,
] as const;

export interface ApiKeyValidation {
  ok: boolean;
  reason?: string;
  warning?: string;
}

function parseDecksMap(raw: unknown): Record<string, string> | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k.length === 0) continue;
    if (typeof v === 'string' && v.length > 0) out[k] = v;
  }
  return out;
}

function parseAnkiBatchSize(value: unknown): AnkiBatchSize {
  return typeof value === 'number' && ANKI_BATCH_SIZES.includes(value as AnkiBatchSize)
    ? (value as AnkiBatchSize)
    : DEFAULT_SETTINGS.ankiBatchSize;
}

export async function loadSettings(storage: Storage): Promise<Settings> {
  const stored = await storage.get([...STORAGE_KEYS]);
  const apiKeyRaw = stored[KEY_API_KEY];
  const skipAudioRaw = stored[KEY_SKIP_AUDIO];

  let deckNames: Record<string, string> = {};
  if (KEY_DECKS in stored) {
    const parsed = parseDecksMap(stored[KEY_DECKS]);
    if (parsed !== null) deckNames = parsed;
  } else {
    const legacy = stored[KEY_LEGACY_DECK_NAME];
    if (typeof legacy === 'string' && legacy.length > 0) {
      deckNames = { el: legacy };
    }
  }

  return {
    apiKey: typeof apiKeyRaw === 'string' ? apiKeyRaw : DEFAULT_SETTINGS.apiKey,
    deckNames,
    skipAudio: typeof skipAudioRaw === 'boolean' ? skipAudioRaw : DEFAULT_SETTINGS.skipAudio,
    ankiBatchSize: parseAnkiBatchSize(stored[KEY_ANKI_BATCH_SIZE]),
  };
}

export async function saveSettings(storage: Storage, partial: Partial<Settings>): Promise<void> {
  const writes: Record<string, unknown> = {};
  if (partial.apiKey !== undefined) writes[KEY_API_KEY] = partial.apiKey;
  if (partial.deckNames !== undefined) {
    const filtered: Record<string, string> = {};
    for (const [k, v] of Object.entries(partial.deckNames)) {
      if (typeof v === 'string' && v.length > 0) filtered[k] = v;
    }
    writes[KEY_DECKS] = filtered;
  }
  if (partial.skipAudio !== undefined) writes[KEY_SKIP_AUDIO] = partial.skipAudio;
  if (partial.ankiBatchSize !== undefined) {
    writes[KEY_ANKI_BATCH_SIZE] = parseAnkiBatchSize(partial.ankiBatchSize);
  }
  if (Object.keys(writes).length === 0) return;
  await storage.set(writes);
}

export function validateApiKey(key: string): ApiKeyValidation {
  if (key.length === 0) {
    return { ok: false, reason: 'API key is empty' };
  }
  if (!key.startsWith('sk-')) {
    return {
      ok: true,
      warning:
        'DeepSeek API keys usually start with “sk-”. Check that the key was copied correctly.',
    };
  }
  return { ok: true };
}

export const __test = {
  KEY_API_KEY,
  KEY_DECKS,
  KEY_LEGACY_DECK_NAME,
  KEY_SKIP_AUDIO,
  KEY_ANKI_BATCH_SIZE,
  STORAGE_KEYS,
};
