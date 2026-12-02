import type { Lexeme } from '../types';
import type { Enrichment, EnrichmentGender, EnrichmentNumber } from './enrich';

const DEFAULT_ANKI_URL = 'http://127.0.0.1:8765';
const DEFAULT_MODEL_NAME = 'Duolingo Word';
const FRENCH_MODEL_NAME = 'Owlcatraz French';
const ANKI_CONNECT_VERSION = 6;
const NOTE_TAGS_BASE = 'duolingo';
const AUDIO_FILENAME_PREFIX = 'duolingo_';

// Bump on any change that alters note content or card templates: morphology
// rule edits, enrichment validation tightening, buildFields output, or
// CARD_TEMPLATES. Existing notes whose `owlcatraz:build:N` tag is below
// BUILD_VERSION get re-rendered through updateNoteFields on the next sync
// (and the template gets re-pushed via updateModelTemplates). This is how
// the deck self-heals without manual delete-and-resync.
//
// v2: rule-3 -οι/-ει/-αι exclusions; enrichment article-on-non-noun
// sanitization; Recognition card typing prompt = TargetWithArticle.
// v3: English field no longer concatenates enrichment.notes — the Notes
// field carries them on the back of the card instead, so the Recognition
// front can't leak morpheme breakdowns or other Greek-shaped hints.
// v4: LemmaKey reformulated as `${language}:${text}` — the LLM-derived
// lemma is no longer part of the key. Existing notes have their LemmaKey
// field rewritten in place via the heal path; identity lookup now keys
// off the stable (Language, Target) fields, so LLM lemma drift no longer
// orphans previously-synced cards.
// v6: French uses its dedicated one-card French → Chinese note type. Bump
// so any notes created by the earlier development build are healed with the
// French article/Chinese meaning fields and current card template.
const BUILD_VERSION = 7;
const BUILD_TAG_PREFIX = 'owlcatraz:build:';
const BUILD_TAG_CURRENT = `${BUILD_TAG_PREFIX}${String(BUILD_VERSION)}`;

export interface NoteData {
  lexeme: Lexeme;
  enrichment: Enrichment;
  language: string;
}

export interface SyncOptions {
  deckName: string;
  modelName?: string;
  ankiUrl?: string;
  fetchImpl?: typeof fetch;
  audioFetchImpl?: typeof fetch;
  skipAudio?: boolean;
  deferAudio?: boolean;
  audioConcurrency?: number;
  batchSize?: number;
  onProgress?: (current: number, total: number, message: string) => void;
  onAudioProgress?: (current: number, total: number, message: string) => void;
}

export interface SyncResult {
  added: number;
  skipped: number;
  updated: number;
  audioStored: number;
  audioFailed: number;
  failed: { lemmaKey: string; reason: string }[];
}

interface InvokeOptions {
  ankiUrl?: string;
  fetchImpl?: typeof fetch;
}

const NOTE_TYPE_FIELDS: readonly string[] = [
  'LemmaKey',
  'Language',
  'English',
  'Target',
  'TargetWithArticle',
  'Lemma',
  'POS',
  'Inflection',
  'Notes',
  'Audio',
];
const FRENCH_NOTE_TYPE_FIELDS: readonly string[] = [...NOTE_TYPE_FIELDS, 'AudioTTS'];
function fieldsForModel(modelName: string): readonly string[] {
  return modelName === FRENCH_MODEL_NAME ? FRENCH_NOTE_TYPE_FIELDS : NOTE_TYPE_FIELDS;
}

const NOTE_TYPE_CSS = `.card { font-family: sans-serif; font-size: 18px; text-align: center; }
.target-large { font-size: 28px; margin: 12px 0; }
.english { font-size: 22px; }
.meta { color: #666; font-size: 14px; font-style: italic; }
.notes { color: #444; font-size: 14px; margin-top: 8px; }
.audio-hint, .type-prompt { color: #999; font-size: 12px; margin-top: 8px; }
.audio-controls { display:flex; align-items:flex-start; justify-content:center; gap:30px; margin:18px auto; }
.audio-item { display:flex; flex-direction:column; align-items:center; gap:7px; min-width:64px; }
.audio-label { color:#666; font-size:14px; line-height:1.2; }`;

interface CardTemplate {
  Name: string;
  Front: string;
  Back: string;
}

const GENERAL_CARD_TEMPLATES: readonly CardTemplate[] = [
  {
    Name: 'Recognition',
    // Typing prompt is the article-prefixed form so the learner internalizes
    // the gender alongside the noun (standard pedagogy for grammatically
    // gendered languages). TargetWithArticle equals Target for non-nouns —
    // no article means the prompt is the bare surface form.
    Front: `<div class="english">{{English}}</div>
{{#Audio}}<div class="audio-hint">Listen first?</div>{{/Audio}}
<div class="type-prompt">{{type:TargetWithArticle}}</div>`,
    Back: `{{FrontSide}}
<hr>
<div class="target-large">{{TargetWithArticle}}</div>
<div class="audio">{{Audio}}</div>
<div class="meta">{{Lemma}} · {{POS}}</div>
{{#Inflection}}<div class="meta">{{Inflection}}</div>{{/Inflection}}
{{#Notes}}<div class="notes">{{Notes}}</div>{{/Notes}}`,
  },
  {
    Name: 'Production',
    Front: `<div class="target-large">{{TargetWithArticle}}</div>
<div class="audio">{{Audio}}</div>`,
    Back: `{{FrontSide}}
<hr>
<div class="english">{{English}}</div>
<div class="meta">{{Lemma}} · {{POS}}</div>
{{#Inflection}}<div class="meta">{{Inflection}}</div>{{/Inflection}}
{{#Notes}}<div class="notes">{{Notes}}</div>{{/Notes}}`,
  },
];

const FRENCH_CARD_TEMPLATES: readonly CardTemplate[] = [
  {
    Name: 'French → Chinese',
    Front: `<div class="target-large">{{TargetWithArticle}}</div>
<div class="audio-controls">
{{#Audio}}<div class="audio-item"><div>{{Audio}}</div><div class="audio-label">原声</div></div>{{/Audio}}
{{#AudioTTS}}<div class="audio-item"><div>{{AudioTTS}}</div><div class="audio-label">TTS</div></div>{{/AudioTTS}}
</div>`,
    Back: `{{FrontSide}}
<hr>
<div class="english">{{English}}</div>`,
  },
];

function templatesForModel(modelName: string): readonly CardTemplate[] {
  return modelName === FRENCH_MODEL_NAME ? FRENCH_CARD_TEMPLATES : GENERAL_CARD_TEMPLATES;
}

const GENDER_ABBR: Record<EnrichmentGender, string> = {
  m: 'masc.',
  f: 'fem.',
  n: 'neut.',
};

const NUMBER_ABBR: Record<EnrichmentNumber, string> = {
  singular: 'sing.',
  plural: 'pl.',
};

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const hashBuf = await crypto.subtle.digest('SHA-256', bytes);
  const arr = new Uint8Array(hashBuf);
  let hex = '';
  for (const b of arr) hex += b.toString(16).padStart(2, '0');
  return hex;
}

function uint8ToBase64(bytes: Uint8Array): string {
  // btoa needs a binary string; build one char-per-byte. Audio MP3s from
  // Duolingo are small (a few hundred KB at most), so the per-byte loop is fine.
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

// Escape a value for use inside Anki's `field:"…"` search syntax. Backslash and
// double-quote are the two metacharacters that can break out of a quoted value;
// everything else (including ':', '*', spaces, non-ASCII) is literal once
// quoted. See https://docs.ankiweb.net/searching.html.
function escapeAnkiQueryValue(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    const t = await response.text();
    return t.slice(0, 200);
  } catch {
    return '<unreadable body>';
  }
}

interface AnkiResponse {
  result: unknown;
  error: string | null;
}

// The generic <T> is an unchecked cast on the response payload — callers MUST
// validate the shape they expect (e.g. Array.isArray, typeof checks) before
// using the value. The cast exists only to make call sites readable.
export async function ankiInvoke<T = unknown>(
  action: string,
  params: object,
  options: InvokeOptions,
): Promise<T> {
  const url = options.ankiUrl ?? DEFAULT_ANKI_URL;
  const f = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await f(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, version: ANKI_CONNECT_VERSION, params }),
    });
  } catch (cause) {
    throw new Error(
      `AnkiConnect request to ${url} failed (action="${action}") — is Anki running with the AnkiConnect addon installed?`,
      { cause },
    );
  }
  if (!response.ok) {
    const body = await readErrorBody(response);
    throw new Error(
      `AnkiConnect HTTP ${String(response.status)} on action "${action}" — is Anki running with AnkiConnect installed? Body: ${body}`,
    );
  }
  let json: unknown;
  try {
    json = await response.json();
  } catch (cause) {
    throw new Error(`AnkiConnect response for action "${action}" was not valid JSON`, {
      cause,
    });
  }
  if (typeof json !== 'object' || json === null) {
    throw new Error(`AnkiConnect response for action "${action}" was not an object`);
  }
  const r = json as Partial<AnkiResponse>;
  if (!('error' in r) || !('result' in r)) {
    throw new Error(`AnkiConnect response for action "${action}" missing result/error fields`);
  }
  if (r.error !== null && r.error !== undefined) {
    throw new Error(`AnkiConnect action "${action}" failed: ${r.error}`);
  }
  return r.result as T;
}

export async function ensureDeck(deckName: string, options: InvokeOptions): Promise<void> {
  const names = await ankiInvoke<string[]>('deckNames', {}, options);
  if (Array.isArray(names) && names.includes(deckName)) return;
  await ankiInvoke('createDeck', { deck: deckName }, options);
}

export async function ensureNoteType(modelName: string, options: InvokeOptions): Promise<void> {
  const expectedFields = fieldsForModel(modelName);
  const templatesForThisModel = templatesForModel(modelName);
  const names = await ankiInvoke<string[]>('modelNames', {}, options);
  if (Array.isArray(names) && names.includes(modelName)) {
    let existing = await ankiInvoke<string[]>('modelFieldNames', { modelName }, options);
    // Upgrade the old French note type by appending AudioTTS only.
    if (
      modelName === FRENCH_MODEL_NAME &&
      Array.isArray(existing) &&
      existing.length === NOTE_TYPE_FIELDS.length &&
      existing.every((field, index) => field === NOTE_TYPE_FIELDS[index])
    ) {
      await ankiInvoke('modelFieldAdd', { modelName, fieldName: 'AudioTTS' }, options);
      existing = await ankiInvoke<string[]>('modelFieldNames', { modelName }, options);
    }
    const valid =
      Array.isArray(existing) &&
      existing.length === expectedFields.length &&
      existing.every((field, index) => field === expectedFields[index]);
    if (!valid) {
      throw new Error(
        `Anki note type "${modelName}" already exists but its fields do not match this extension's schema. ` +
          `Expected [${expectedFields.join(', ')}], got [${Array.isArray(existing) ? existing.join(', ') : String(existing)}]. ` +
          'No notes were changed. Check the field names/order or use a fresh note type.',
      );
    }
    const stored = (await ankiInvoke<unknown>('modelTemplates', { modelName }, options)) as Record<
      string,
      { Front?: string; Back?: string }
    > | null;
    let match = stored !== null && typeof stored === 'object';
    if (match && stored !== null) {
      for (const template of templatesForThisModel) {
        const have = stored[template.Name];
        if (!have || have.Front !== template.Front || have.Back !== template.Back) {
          match = false;
          break;
        }
      }
    }
    if (!match) {
      const templates: Record<string, { Front: string; Back: string }> = {};
      for (const template of templatesForThisModel)
        templates[template.Name] = { Front: template.Front, Back: template.Back };
      await ankiInvoke('updateModelTemplates', { model: { name: modelName, templates } }, options);
    }
    return;
  }
  await ankiInvoke(
    'createModel',
    {
      modelName,
      inOrderFields: expectedFields,
      css: NOTE_TYPE_CSS,
      isCloze: false,
      cardTemplates: templatesForThisModel,
    },
    options,
  );
}

export function formatPOS(enrichment: Enrichment): string {
  switch (enrichment.pos) {
    case 'noun': {
      const parts: string[] = [];
      if (enrichment.gender !== null) parts.push(GENDER_ABBR[enrichment.gender]);
      if (enrichment.number !== null) parts.push(NUMBER_ABBR[enrichment.number]);
      return parts.length > 0 ? `noun (${parts.join(', ')})` : 'noun';
    }
    case 'verb':
    case 'adjective':
    case 'phrase':
    case 'pronoun':
    case 'article':
    case 'preposition':
    case 'particle':
    case 'adverb':
    case 'interjection':
    case 'other':
      return enrichment.pos;
    default: {
      // Future-proof: if EnrichmentPOS gains a member, this fails both at
      // compile time (the never binding) and at runtime (clear message).
      const _exhaustive: never = enrichment.pos;
      throw new Error(`formatPOS: unexpected pos ${String(_exhaustive)}`);
    }
  }
}

// LemmaKey schema: `${language}:${text}`. Both components come straight
// from Duolingo and never change for a given lexeme. Stored as the note's
// first field so Anki's first-field-based duplicate detection has a
// stable handle. Earlier versions included enrichment.lemma here; since
// `lemma` is LLM-derived, occasional drift (e.g. διαβάζει → lemma
// διαβάζω today, διαβάζομαι tomorrow) silently forked the deck — every
// re-classified inflection orphaned its old note and created a new one
// from scratch. NOTE: identity lookup in fetchExistingNotes reads
// (Language, Target) directly from stored fields rather than recomputing
// this key, so LemmaKey itself can change form again in the future
// without breaking the heal path.
function computeLemmaKey(note: NoteData): string {
  return `${note.language}:${note.lexeme.text}`;
}

function buildFields(
  note: NoteData,
  audioField: string,
): { lemmaKey: string; fields: Record<string, string> } {
  const { lexeme, enrichment, language } = note;
  const lemmaKey = computeLemmaKey(note);
  // English is the bare gloss only. enrichment.notes is intentionally NOT
  // concatenated here — it lands on the back via the Notes field. The
  // Recognition card shows English on the front, so any Greek-language hint
  // (morpheme breakdown, root words, etc.) appended here would leak the
  // answer the learner is being asked to type.
  const english =
    language === 'fr'
      ? (enrichment.meaningZh ?? lexeme.translations.join(' / '))
      : lexeme.translations.join(' / ');
  const targetWithArticle =
    enrichment.article !== null ? `${enrichment.article} ${lexeme.text}` : lexeme.text;
  const fields: Record<string, string> = {
    LemmaKey: lemmaKey,
    Language: language,
    English: english,
    Target: lexeme.text,
    TargetWithArticle: targetWithArticle,
    Lemma: enrichment.lemma,
    POS: formatPOS(enrichment),
    Inflection: enrichment.inflection ?? '',
    Notes: enrichment.notes ?? '',
    Audio: audioField,
    ...(language === 'fr' ? { AudioTTS: '' } : {}),
  };
  return { lemmaKey, fields };
}

interface ExistingNote {
  noteId: number;
  fields: Record<string, string>;
  tags: string[];
}

// Query Anki for every note already in our deck under our model, returning
// the existing note metadata (id, fields, tags) keyed by stable identity
// `${Language}:${Target}`. Both fields are Duolingo-sourced and never
// change for a given lexeme, so the map is impervious to LemmaKey schema
// changes or LLM enrichment drift. Lets syncToAnki:
//   1. skip notes whose build tag is current (no audio fetch, no addNotes);
//   2. update notes whose build tag is older (changed fields rebuilt in
//      place via updateNoteFields, preserving review history); and
//   3. compare candidate fields against existing ones to skip no-op writes
//      so AnkiWeb sync deltas only include actually-changed notes.
// Notes missing either field are skipped — they predate this schema or
// were authored by hand and can't be safely matched against a lexeme.
async function fetchExistingNotes(
  deckName: string,
  modelName: string,
  invokeOpts: InvokeOptions,
): Promise<Map<string, ExistingNote>> {
  const query = `deck:"${escapeAnkiQueryValue(deckName)}" note:"${escapeAnkiQueryValue(modelName)}"`;
  const ids = await ankiInvoke<unknown>('findNotes', { query }, invokeOpts);
  const out = new Map<string, ExistingNote>();
  if (!Array.isArray(ids) || ids.length === 0) return out;
  const info = await ankiInvoke<unknown>('notesInfo', { notes: ids }, invokeOpts);
  if (!Array.isArray(info)) return out;
  for (const note of info) {
    if (typeof note !== 'object' || note === null) continue;
    const n = note as Record<string, unknown>;
    const noteId = typeof n['noteId'] === 'number' ? n['noteId'] : null;
    const fieldsRaw = n['fields'];
    if (noteId === null || typeof fieldsRaw !== 'object' || fieldsRaw === null) continue;
    const fields: Record<string, string> = {};
    for (const [name, entry] of Object.entries(fieldsRaw as Record<string, unknown>)) {
      if (typeof entry === 'object' && entry !== null) {
        const value = (entry as Record<string, unknown>)['value'];
        if (typeof value === 'string') fields[name] = value;
      }
    }
    const language = fields['Language'];
    const target = fields['Target'];
    if (typeof language !== 'string' || language === '') continue;
    if (typeof target !== 'string' || target === '') continue;
    const tagsRaw = n['tags'];
    const tags: string[] = Array.isArray(tagsRaw)
      ? tagsRaw.filter((t) => typeof t === 'string')
      : [];
    out.set(`${language}:${target}`, { noteId, fields, tags });
  }
  return out;
}

class AudioDownloadError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AudioDownloadError';
  }
}
interface PendingAudio {
  noteId: number;
  note: NoteData;
  lemmaKey: string;
}
async function storeOriginalAudio(
  url: string,
  options: SyncOptions,
  invokeOpts: InvokeOptions,
): Promise<string> {
  const fetchAudio = options.audioFetchImpl ?? options.fetchImpl ?? fetch;
  let bytes: Uint8Array;
  try {
    const response = await fetchAudio(url);
    if (!response.ok) throw new Error(`audio fetch HTTP ${String(response.status)}`);
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    throw new AudioDownloadError(error instanceof Error ? error.message : String(error), {
      cause: error,
    });
  }
  const hash = await sha256Hex(url);
  const filename = `${AUDIO_FILENAME_PREFIX}${hash}.mp3`;
  await ankiInvoke('storeMediaFile', { filename, data: uint8ToBase64(bytes) }, invokeOpts);
  return `[sound:${filename}]`;
}
async function backfillAudio(
  queue: PendingAudio[],
  options: SyncOptions,
  invokeOpts: InvokeOptions,
  result: SyncResult,
): Promise<void> {
  const concurrency = Math.max(1, Math.min(5, Math.floor(options.audioConcurrency ?? 3)));
  const tasks = new Map<string, Promise<string>>();
  let next = 0;
  let completed = 0;
  const getAudio = (url: string): Promise<string> => {
    let task = tasks.get(url);
    if (!task) {
      task = storeOriginalAudio(url, options, invokeOpts);
      tasks.set(url, task);
    }
    return task;
  };
  const worker = async (): Promise<void> => {
    while (true) {
      const index = next++;
      const item = queue[index];
      if (!item) return;
      const url = item.note.lexeme.audioURL;
      if (url) {
        try {
          const audioTag = await getAudio(url);
          // Partial field update means AudioTTS stays untouched.
          await ankiInvoke(
            'updateNoteFields',
            { note: { id: item.noteId, fields: { Audio: audioTag } } },
            invokeOpts,
          );
          result.audioStored += 1;
        } catch (error) {
          if (!(error instanceof AudioDownloadError)) throw error;
          result.audioFailed += 1;
          result.failed.push({ lemmaKey: item.lemmaKey, reason: error.message });
        }
      }
      completed += 1;
      options.onAudioProgress?.(
        completed,
        queue.length,
        `Original audio: ${String(completed)} / ${String(queue.length)}.`,
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
}

function hasCurrentBuildTag(tags: readonly string[]): boolean {
  return tags.includes(BUILD_TAG_CURRENT);
}

// Matches only the auto-managed numeric build-version tags (owlcatraz:build:0,
// owlcatraz:build:1, …). Narrower than `startsWith(BUILD_TAG_PREFIX)` so a
// user who manually tags notes with anything else under the same prefix
// (owlcatraz:build:in-review, etc.) doesn't lose those tags on heal.
const STALE_BUILD_TAG_RE = /^owlcatraz:build:\d+$/;

// Build the next tag list for a note: keep everything that isn't an
// auto-managed build-version tag, then add BUILD_TAG_CURRENT. Strips stale
// `owlcatraz:build:N` numeric tags so a note doesn't accumulate one tag per
// build version over its lifetime.
function nextTags(prev: readonly string[], language: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of prev) {
    if (STALE_BUILD_TAG_RE.test(t)) continue;
    if (!seen.has(t)) {
      out.push(t);
      seen.add(t);
    }
  }
  for (const required of [NOTE_TAGS_BASE, language, BUILD_TAG_CURRENT]) {
    if (!seen.has(required)) {
      out.push(required);
      seen.add(required);
    }
  }
  return out;
}

function fieldsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

export async function syncToAnki(notes: NoteData[], options: SyncOptions): Promise<SyncResult> {
  const result: SyncResult = {
    added: 0,
    skipped: 0,
    updated: 0,
    audioStored: 0,
    audioFailed: 0,
    failed: [],
  };
  const ankiUrl = options.ankiUrl ?? DEFAULT_ANKI_URL;
  const fetchImpl = options.fetchImpl ?? fetch;
  const modelName =
    options.modelName ?? (notes[0]?.language === 'fr' ? FRENCH_MODEL_NAME : DEFAULT_MODEL_NAME);
  const invokeOpts: InvokeOptions = { ankiUrl, fetchImpl };
  const version = await ankiInvoke<unknown>('version', {}, invokeOpts);
  if (typeof version !== 'number' || version < ANKI_CONNECT_VERSION) {
    throw new Error(
      `AnkiConnect returned version ${String(version)} but ${String(ANKI_CONNECT_VERSION)}+ is required. Install/update AnkiConnect.`,
    );
  }
  await ensureDeck(options.deckName, invokeOpts);
  await ensureNoteType(modelName, invokeOpts);
  if (notes.length === 0) return result;

  const existingByKey = await fetchExistingNotes(options.deckName, modelName, invokeOpts);
  const toUpdate: { lemmaKey: string; existing: ExistingNote; note: NoteData }[] = [];
  const toAdd: { lemmaKey: string; note: NoteData }[] = [];
  const audioQueue: PendingAudio[] = [];
  for (const note of notes) {
    const lemmaKey = computeLemmaKey(note);
    const existing = existingByKey.get(`${note.language}:${note.lexeme.text}`);
    if (!existing) {
      toAdd.push({ lemmaKey, note });
      continue;
    }
    const existingAudio = existing.fields['Audio'] ?? '';
    if (hasCurrentBuildTag(existing.tags)) {
      result.skipped += 1;
      if (!existingAudio && note.lexeme.audioURL && options.skipAudio !== true) {
        audioQueue.push({ noteId: existing.noteId, note, lemmaKey });
      }
    } else {
      toUpdate.push({ lemmaKey, existing, note });
    }
  }

  let processed = result.skipped;
  options.onProgress?.(processed, notes.length, 'Checking existing notes in Anki…');
  for (const candidate of toUpdate) {
    const existingAudio = candidate.existing.fields['Audio'] ?? '';
    const { fields } = buildFields(candidate.note, existingAudio);
    if (candidate.note.language === 'fr') {
      fields['AudioTTS'] = candidate.existing.fields['AudioTTS'] ?? '';
    }
    try {
      if (!fieldsEqual(fields, candidate.existing.fields)) {
        await ankiInvoke(
          'updateNoteFields',
          { note: { id: candidate.existing.noteId, fields } },
          invokeOpts,
        );
        result.updated += 1;
      } else {
        result.skipped += 1;
      }
      await ankiInvoke(
        'updateNoteTags',
        {
          note: candidate.existing.noteId,
          tags: nextTags(candidate.existing.tags, candidate.note.language),
        },
        invokeOpts,
      );
      if (!existingAudio && candidate.note.lexeme.audioURL && options.skipAudio !== true) {
        audioQueue.push({
          noteId: candidate.existing.noteId,
          note: candidate.note,
          lemmaKey: candidate.lemmaKey,
        });
      }
    } catch (error) {
      result.failed.push({
        lemmaKey: candidate.lemmaKey,
        reason: `update failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
    processed += 1;
    options.onProgress?.(
      processed,
      notes.length,
      `Checked/updated notes: ${String(processed)} / ${String(notes.length)}.`,
    );
  }

  const batchSize = options.batchSize ?? 50;
  if (!Number.isInteger(batchSize) || batchSize < 1)
    throw new Error(`Invalid batchSize: ${String(batchSize)}`);
  for (let offset = 0; offset < toAdd.length; offset += batchSize) {
    const candidates = toAdd.slice(offset, offset + batchSize);
    const built = candidates.map((candidate) => {
      const { fields } = buildFields(candidate.note, '');
      return { lemmaKey: candidate.lemmaKey, fields, language: candidate.note.language };
    });
    const payload = built.map((item) => ({
      deckName: options.deckName,
      modelName,
      fields: item.fields,
      options: {
        allowDuplicate: false,
        duplicateScope: 'deck',
        duplicateScopeOptions: {
          deckName: options.deckName,
          checkChildren: false,
          checkAllModels: false,
        },
      },
      tags: [NOTE_TAGS_BASE, item.language, BUILD_TAG_CURRENT],
    }));
    let ids: (number | null)[];
    try {
      ids = await ankiInvoke<(number | null)[]>('addNotes', { notes: payload }, invokeOpts);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const duplicates = message.match(/cannot create note because it is a duplicate/g);
      if (message.includes('"addNotes"') && duplicates && duplicates.length === payload.length) {
        ids = new Array<number | null>(payload.length).fill(null);
      } else {
        throw error;
      }
    }
    if (!Array.isArray(ids) || ids.length !== built.length) {
      throw new Error(
        `AnkiConnect addNotes returned ${String(Array.isArray(ids) ? ids.length : 'non-array')} entries; expected ${String(built.length)}`,
      );
    }
    for (let index = 0; index < ids.length; index += 1) {
      const id = ids[index];
      const builtNote = built[index];
      const candidate = candidates[index];
      if (!builtNote || !candidate) continue;
      let noteId = typeof id === 'number' ? id : null;
      if (noteId === null) {
        const query = `deck:"${escapeAnkiQueryValue(options.deckName)}" LemmaKey:"${escapeAnkiQueryValue(builtNote.lemmaKey)}"`;
        const found = await ankiInvoke<number[]>('findNotes', { query }, invokeOpts);
        noteId = Array.isArray(found) && typeof found[0] === 'number' ? found[0] : null;
        if (noteId !== null) result.skipped += 1;
        else
          result.failed.push({
            lemmaKey: builtNote.lemmaKey,
            reason: 'addNotes returned null but no existing note found',
          });
      } else {
        result.added += 1;
      }
      if (noteId !== null && candidate.note.lexeme.audioURL && options.skipAudio !== true) {
        audioQueue.push({ noteId, note: candidate.note, lemmaKey: candidate.lemmaKey });
      }
    }
    processed += candidates.length;
    options.onProgress?.(
      Math.min(processed, notes.length),
      notes.length,
      `Created text batch ${String(Math.floor(offset / batchSize) + 1)}; original audio queued separately.`,
    );
  }

  if (options.skipAudio !== true && options.deferAudio !== true) {
    await backfillAudio(audioQueue, options, invokeOpts, result);
  }
  return result;
}

// Exported for tests so they can introspect the model creation payload without
// reaching into module internals.
export const __test = {
  NOTE_TYPE_FIELDS,
  FRENCH_NOTE_TYPE_FIELDS,
  NOTE_TYPE_CSS,
  CARD_TEMPLATES: GENERAL_CARD_TEMPLATES,
  FRENCH_CARD_TEMPLATES,
  DEFAULT_MODEL_NAME,
  DEFAULT_ANKI_URL,
  BUILD_VERSION,
  BUILD_TAG_CURRENT,
  BUILD_TAG_PREFIX,
};
