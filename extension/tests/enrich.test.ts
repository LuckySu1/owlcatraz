import { describe, expect, it, vi } from 'vitest';
import {
  __test,
  chromeStorageAdapter,
  enrichLexemes,
  memoryStorage,
  type Enrichment,
  type EnrichmentInput,
  type Storage,
} from '../src/lib/enrich';
import type { MorphologyResult } from '../src/lib/lang/types';
import { el } from '../src/lib/lang/el';
import { fr } from '../src/lib/lang/fr';

const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions';

function lex(text: string, translations: string[] = []): EnrichmentInput['lexeme'] {
  return { text, translations, audioURL: null, isNew: false };
}

function passthrough(text: string): EnrichmentInput {
  const morphology: MorphologyResult = {
    text,
    pos: 'noun',
    gender: 'n',
    number: 'singular',
    article: 'το',
    confidence: 'high',
    reason: '-μα ending → neuter',
    needsEnrichment: false,
  };
  return { lexeme: lex(text), morphology };
}

function needsLlm(text: string, translations: string[] = []): EnrichmentInput {
  const morphology: MorphologyResult = {
    text,
    pos: 'verb',
    gender: null,
    number: null,
    article: null,
    confidence: 'medium',
    reason: '-ω ending → likely verb',
    needsEnrichment: true,
  };
  return { lexeme: lex(text, translations), morphology };
}

function makeEnrichment(partial: Partial<Enrichment> & { text: string }): Enrichment {
  return {
    pos: 'verb',
    gender: null,
    number: null,
    article: null,
    lemma: partial.text,
    inflection: null,
    notes: null,
    ...partial,
  };
}

function mockToolResponse(enrichments: unknown[]): Response {
  const body = {
    id: 'chatcmpl_test',
    choices: [
      {
        index: 0,
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_test',
              type: 'function',
              function: { name: __test.TOOL_NAME, arguments: JSON.stringify({ enrichments }) },
            },
          ],
        },
      },
    ],
  };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('enrichLexemes — pass-through', () => {
  it('synthesizes enrichments from high-confidence morphology without calling fetch', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const storage = memoryStorage();
    const result = await enrichLexemes([passthrough('γεύμα'), passthrough('όνομα')], {
      apiKey: 'sk-test',
      languageModule: el,
      storage,
      fetchImpl,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      text: 'γεύμα',
      pos: 'noun',
      gender: 'n',
      number: 'singular',
      article: 'το',
      lemma: 'γεύμα',
      inflection: null,
      notes: null,
    });
    expect(result[1]?.text).toBe('όνομα');
  });

  it('does NOT synthesize for a high-confidence plural — falls through to LLM', async () => {
    // No current morphology rule emits plural at confidence='high', but if one
    // is added later the singular can't be derived without the LLM.
    const pluralHint: MorphologyResult = {
      text: 'γεύματα',
      pos: 'noun',
      gender: 'n',
      number: 'plural',
      article: 'τα',
      confidence: 'high',
      reason: '(hypothetical) -ματα plural of -μα',
      needsEnrichment: false,
    };
    const fetchImpl = vi.fn(async () =>
      mockToolResponse([
        {
          text: 'γεύματα',
          pos: 'noun',
          gender: 'n',
          number: 'plural',
          article: 'τα',
          lemma: 'γεύμα',
          inflection: 'plural of γεύμα',
        },
      ]),
    ) as unknown as typeof fetch;
    const result = await enrichLexemes([{ lexeme: lex('γεύματα'), morphology: pluralHint }], {
      apiKey: 'sk',
      languageModule: el,
      storage: memoryStorage(),
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result[0]?.lemma).toBe('γεύμα');
  });
});

describe('enrichLexemes — cache hit', () => {
  it('returns the cached enrichment and never calls fetch', async () => {
    const text = 'διαβάζω';
    const key = await __test.cacheKey(el.code, text);
    const enrichment: Enrichment = makeEnrichment({
      text,
      pos: 'verb',
      lemma: 'διαβάζω',
      inflection: '1sg present',
    });
    const storage = memoryStorage({
      [key]: { enrichment, cachedAt: 1234567890 },
    });
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const result = await enrichLexemes([needsLlm(text, ['I read'])], {
      apiKey: 'sk-test',
      languageModule: el,
      storage,
      fetchImpl,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result).toEqual([enrichment]);
  });
});

describe('enrichLexemes — cache miss → API call', () => {
  it('issues exactly one fetch with the expected URL/headers/body and writes the cache', async () => {
    const text = 'διαβάζω';
    const enrichment = makeEnrichment({
      text,
      pos: 'verb',
      lemma: 'διαβάζω',
      inflection: '1sg present indicative',
    });
    const fetchImpl = vi.fn(async () => mockToolResponse([enrichment])) as unknown as typeof fetch;
    const storage = memoryStorage();

    const result = await enrichLexemes([needsLlm(text, ['I read'])], {
      apiKey: 'sk-test',
      languageModule: el,
      storage,
      fetchImpl,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const calls = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls;
    const firstCall = calls[0];
    expect(firstCall).toBeDefined();
    const [url, init] = firstCall as [string, RequestInit];
    expect(url).toBe(DEEPSEEK_URL);

    const headers = init.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer sk-test');
    expect(headers['content-type']).toBe('application/json');

    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body as string) as {
      model: string;
      tools: { type: string; function: { name: string; parameters: unknown } }[];
      tool_choice: { type: string; function: { name: string } };
      thinking: { type: string };
      messages: { role: string; content: string }[];
    };
    expect(body.model).toBe('deepseek-flash');
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body.tools).toHaveLength(1);
    expect(body.tools[0]?.type).toBe('function');
    expect(body.tools[0]?.function.name).toBe('record_enrichments');
    expect(body.tool_choice).toEqual({
      type: 'function',
      function: { name: 'record_enrichments' },
    });
    expect(body.messages[0]?.role).toBe('system');
    expect(body.messages[0]?.content).toContain('Greek linguistics');
    expect(body.messages[1]?.role).toBe('user');
    expect(body.messages[1]?.content).toContain(text);

    expect(result).toEqual([enrichment]);

    // Cache populated.
    const key = await __test.cacheKey(el.code, text);
    const stored = await storage.get([key]);
    expect(stored[key]).toBeDefined();
    const entry = stored[key] as { enrichment: Enrichment; cachedAt: number };
    expect(entry.enrichment).toEqual(enrichment);
    expect(typeof entry.cachedAt).toBe('number');
  });

  it('honors a model override', async () => {
    const fetchImpl = vi.fn(async () =>
      mockToolResponse([makeEnrichment({ text: 'γράφω', pos: 'verb', lemma: 'γράφω' })]),
    ) as unknown as typeof fetch;
    await enrichLexemes([needsLlm('γράφω')], {
      apiKey: 'sk',
      languageModule: el,
      model: 'deepseek-v4-pro',
      storage: memoryStorage(),
      fetchImpl,
    });
    const calls = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls;
    const init = (calls[0] as [string, RequestInit])[1];
    const body = JSON.parse(init.body as string) as { model: string };
    expect(body.model).toBe('deepseek-v4-pro');
  });
});

describe('enrichLexemes — batching', () => {
  it('splits 150 lexemes into two API calls (100 + 50) and writes both to cache', async () => {
    const inputs: EnrichmentInput[] = [];
    for (let i = 0; i < 150; i += 1) {
      inputs.push(needsLlm(`λέξη${String(i)}`));
    }

    let callIdx = 0;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(((init?.body as string) ?? '') || '{}') as {
        messages: { content: string }[];
      };
      // Pull the embedded JSON payload of lexemes back out of the user message
      // and produce one enrichment per supplied text.
      const content = body.messages[1]?.content ?? '';
      const match = content.match(/Lexemes to enrich[^:]*:\n(\[.*\])$/s);
      const parsed = match ? (JSON.parse(match[1] ?? '[]') as { text: string }[]) : [];
      callIdx += 1;
      return mockToolResponse(
        parsed.map((l) => makeEnrichment({ text: l.text, pos: 'verb', lemma: l.text })),
      );
    }) as unknown as typeof fetch;

    const storage = memoryStorage();
    const result = await enrichLexemes(inputs, {
      apiKey: 'sk',
      languageModule: el,
      storage,
      fetchImpl,
    });

    expect(callIdx).toBe(2);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result).toHaveLength(150);

    // Verify per-call batch sizes by inspecting the request bodies.
    const calls = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls;
    const sizes = calls.map((c) => {
      const init = (c as [string, RequestInit])[1];
      const body = JSON.parse(init.body as string) as { messages: { content: string }[] };
      const content = body.messages[1]?.content ?? '';
      const m = content.match(/Lexemes to enrich[^:]*:\n(\[.*\])$/s);
      return (JSON.parse(m?.[1] ?? '[]') as unknown[]).length;
    });
    expect(sizes.sort((a, b) => b - a)).toEqual([100, 50]);

    // All 150 must be in cache.
    const keys = await Promise.all(inputs.map((i) => __test.cacheKey(el.code, i.lexeme.text)));
    const stored = await storage.get(keys);
    expect(Object.keys(stored)).toHaveLength(150);
  });

  it('honors a custom batchSize', async () => {
    const inputs = [needsLlm('a'), needsLlm('b'), needsLlm('c'), needsLlm('d'), needsLlm('e')];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(((init?.body as string) ?? '') || '{}') as {
        messages: { content: string }[];
      };
      const content = body.messages[1]?.content ?? '';
      const m = content.match(/Lexemes to enrich[^:]*:\n(\[.*\])$/s);
      const parsed = JSON.parse(m?.[1] ?? '[]') as { text: string }[];
      return mockToolResponse(
        parsed.map((l) => makeEnrichment({ text: l.text, pos: 'verb', lemma: l.text })),
      );
    }) as unknown as typeof fetch;

    await enrichLexemes(inputs, {
      apiKey: 'sk',
      languageModule: el,
      batchSize: 2,
      storage: memoryStorage(),
      fetchImpl,
    });
    // 5 inputs / batchSize 2 = 3 calls (2, 2, 1).
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});

describe('enrichLexemes — LLM omissions', () => {
  it('re-queues missing items so a subsequent batch picks them up', async () => {
    // The model occasionally drops an entry from a tool-call array on large
    // batches (user-reported: ζέβρα disappeared from a 100-item run). The
    // queue-based loop should pick up the dropped entry on the next batch.
    const inputs = [needsLlm('a'), needsLlm('b'), needsLlm('c')];
    let callIdx = 0;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      callIdx += 1;
      const body = JSON.parse(((init?.body as string) ?? '') || '{}') as {
        messages: { content: string }[];
      };
      const content = body.messages[1]?.content ?? '';
      const m = content.match(/Lexemes to enrich[^:]*:\n(\[.*\])$/s);
      const parsed = JSON.parse(m?.[1] ?? '[]') as { text: string }[];
      // First call: drop 'b'. Second call: return whatever we got.
      const texts = parsed.map((p) => p.text);
      const returned = callIdx === 1 ? texts.filter((t) => t !== 'b') : texts;
      return mockToolResponse(
        returned.map((t) => makeEnrichment({ text: t, pos: 'verb', lemma: t })),
      );
    }) as unknown as typeof fetch;

    const storage = memoryStorage();
    const result = await enrichLexemes(inputs, {
      apiKey: 'sk',
      languageModule: el,
      storage,
      fetchImpl,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result).toHaveLength(3);
    expect(result.map((r) => r.text)).toEqual(['a', 'b', 'c']);
    // Second call received only the dropped item.
    const calls = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls;
    const secondInit = (calls[1] as [string, RequestInit])[1];
    const secondBody = JSON.parse(secondInit.body as string) as {
      messages: { content: string }[];
    };
    const secondMatch = secondBody.messages[1]?.content.match(
      /Lexemes to enrich[^:]*:\n(\[.*\])$/s,
    );
    const secondParsed = JSON.parse(secondMatch?.[1] ?? '[]') as { text: string }[];
    expect(secondParsed.map((p) => p.text)).toEqual(['b']);
    // Cache populated for all three (including the recovered one).
    const keys = await Promise.all(inputs.map((i) => __test.cacheKey(el.code, i.lexeme.text)));
    const stored = await storage.get(keys);
    expect(Object.keys(stored)).toHaveLength(3);
  });

  it('throws after repeatedly omitting the same item', async () => {
    // If the LLM refuses an input three times in a row, give up rather than
    // looping forever. Three is enough for transient drops; persistent
    // refusal is a real signal worth surfacing.
    const fetchImpl = vi.fn(async () => mockToolResponse([])) as unknown as typeof fetch;
    await expect(
      enrichLexemes([needsLlm('a')], {
        apiKey: 'sk',
        languageModule: el,
        storage: memoryStorage(),
        fetchImpl,
      }),
    ).rejects.toThrow(/repeatedly omitted "a".*3 attempts/);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});

describe('enrichLexemes — per-batch progress', () => {
  function echoFetch(): typeof fetch {
    return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(((init?.body as string) ?? '') || '{}') as {
        messages: { content: string }[];
      };
      const content = body.messages[1]?.content ?? '';
      const m = content.match(/Lexemes to enrich[^:]*:\n(\[.*\])$/s);
      const parsed = JSON.parse(m?.[1] ?? '[]') as { text: string }[];
      return mockToolResponse(parsed.map((p) => makeEnrichment({ text: p.text, lemma: p.text })));
    }) as unknown as typeof fetch;
  }

  it('emits (enriched, total) before each batch plus a final tick', async () => {
    const inputs = ['a', 'b', 'c', 'd', 'e'].map((t) => needsLlm(t));
    const progress: Array<[number, number]> = [];
    await enrichLexemes(inputs, {
      apiKey: 'sk',
      languageModule: el,
      storage: memoryStorage(),
      fetchImpl: echoFetch(),
      batchSize: 2,
      onProgress: (enriched, total) => progress.push([enriched, total]),
    });
    // 5 LLM-bound words / batchSize 2 = 3 batches → 3 pre-call ticks + 1 final.
    expect(progress).toEqual([
      [0, 5],
      [2, 5],
      [4, 5],
      [5, 5],
    ]);
  });

  it('does not call onProgress when nothing is LLM-bound (all synthesized)', async () => {
    const inputs = [passthrough('γεύμα'), passthrough('όνομα')];
    const fetchImpl = vi.fn(async () => {
      throw new Error('should not reach the API');
    }) as unknown as typeof fetch;
    let calls = 0;
    const result = await enrichLexemes(inputs, {
      apiKey: 'sk',
      languageModule: el,
      storage: memoryStorage(),
      fetchImpl,
      onProgress: () => {
        calls += 1;
      },
    });
    expect(result).toHaveLength(2);
    expect(calls).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('enrichLexemes — mixed (cached + pass-through + LLM)', () => {
  it('sends exactly the LLM-bound subset to the API and returns all results in input order', async () => {
    // 10 inputs:
    // - 3 cached (verb lemmas) at positions 0, 4, 7
    // - 4 pass-through (high-confidence -μα nouns) at positions 1, 2, 6, 9
    // - 3 LLM-bound at positions 3, 5, 8
    const cachedTexts = ['διαβάζω', 'γράφω', 'τρώω'];
    const passthroughTexts = ['γεύμα', 'όνομα', 'σύστημα', 'δράμα'];
    const llmTexts = ['πελεκάνος', 'οδός', 'λάθος'];

    const cachedEnrichments = new Map<string, Enrichment>();
    const storageInit: Record<string, unknown> = {};
    for (const t of cachedTexts) {
      const e = makeEnrichment({ text: t, pos: 'verb', lemma: t, inflection: '1sg present' });
      cachedEnrichments.set(t, e);
      const k = await __test.cacheKey(el.code, t);
      storageInit[k] = { enrichment: e, cachedAt: 1 };
    }

    const inputs: EnrichmentInput[] = [
      needsLlm(cachedTexts[0]!),
      passthrough(passthroughTexts[0]!),
      passthrough(passthroughTexts[1]!),
      needsLlm(llmTexts[0]!),
      needsLlm(cachedTexts[1]!),
      needsLlm(llmTexts[1]!),
      passthrough(passthroughTexts[2]!),
      needsLlm(cachedTexts[2]!),
      needsLlm(llmTexts[2]!),
      passthrough(passthroughTexts[3]!),
    ];

    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(((init?.body as string) ?? '') || '{}') as {
        messages: { content: string }[];
      };
      const content = body.messages[1]?.content ?? '';
      const m = content.match(/Lexemes to enrich[^:]*:\n(\[.*\])$/s);
      const parsed = JSON.parse(m?.[1] ?? '[]') as { text: string }[];
      // Verify the body holds only the 3 LLM-bound texts.
      const texts = parsed.map((p) => p.text).sort();
      expect(texts).toEqual([...llmTexts].sort());
      return mockToolResponse(
        parsed.map((l) =>
          makeEnrichment({ text: l.text, pos: 'noun', gender: 'm', article: 'ο', lemma: l.text }),
        ),
      );
    }) as unknown as typeof fetch;

    const storage = memoryStorage(storageInit);
    const result = await enrichLexemes(inputs, {
      apiKey: 'sk',
      languageModule: el,
      storage,
      fetchImpl,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result).toHaveLength(10);
    expect(result.map((r) => r.text)).toEqual([
      cachedTexts[0],
      passthroughTexts[0],
      passthroughTexts[1],
      llmTexts[0],
      cachedTexts[1],
      llmTexts[1],
      passthroughTexts[2],
      cachedTexts[2],
      llmTexts[2],
      passthroughTexts[3],
    ]);
    expect(result[0]).toEqual(cachedEnrichments.get(cachedTexts[0]!));
    expect(result[1]?.pos).toBe('noun');
    expect(result[1]?.article).toBe('το');
    expect(result[3]?.pos).toBe('noun'); // LLM-returned
  });
});

describe('enrichLexemes — French → Chinese', () => {
  it('requests Chinese meanings and returns the indefinite article for French nouns', async () => {
    const input: EnrichmentInput = {
      lexeme: lex('maison', ['house']),
      morphology: fr.inferMorphology(lex('maison', ['house'])),
    };
    const requestBodies: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      requestBodies.push(JSON.parse((init?.body as string) ?? '{}') as Record<string, unknown>);
      return mockToolResponse([
        {
          text: 'maison',
          pos: 'noun',
          gender: 'f',
          number: 'singular',
          article: 'une',
          lemma: 'maison',
          inflection: null,
          notes: null,
          meaningZh: '房子；住宅',
        },
      ]);
    }) as unknown as typeof fetch;

    const [result] = await enrichLexemes([input], {
      apiKey: 'sk-test',
      languageModule: fr,
      storage: memoryStorage(),
      fetchImpl,
    });

    expect(result).toMatchObject({
      text: 'maison',
      pos: 'noun',
      gender: 'f',
      number: 'singular',
      article: 'une',
      lemma: 'maison',
      meaningZh: '房子；住宅',
    });
    const requestBody = requestBodies[0];
    if (requestBody === undefined) throw new Error('DeepSeek fetch was not called');
    const body = requestBody as unknown as {
      thinking?: { type?: string };
      tool_choice?: unknown;
      tools?: Array<{
        function?: {
          parameters?: {
            properties?: {
              enrichments?: { items?: { required?: string[] } };
            };
          };
        };
      }>;
    };
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body.tool_choice).toEqual({
      type: 'function',
      function: { name: 'record_enrichments' },
    });
    expect(
      body.tools?.[0]?.function?.parameters?.properties?.enrichments?.items?.required,
    ).toContain('meaningZh');
    expect(
      body.tools?.[0]?.function?.parameters?.properties?.enrichments?.items?.required,
    ).toContain('article');
  });

  it('rejects a French noun when its gender or indefinite article is missing', async () => {
    const input: EnrichmentInput = {
      lexeme: lex('maison', ['house']),
      morphology: fr.inferMorphology(lex('maison', ['house'])),
    };
    const fetchImpl = vi.fn(async () =>
      mockToolResponse([
        {
          text: 'maison',
          pos: 'noun',
          gender: null,
          number: 'singular',
          article: null,
          lemma: 'maison',
          inflection: null,
          notes: null,
          meaningZh: '房子',
        },
      ]),
    ) as unknown as typeof fetch;

    await expect(
      enrichLexemes([input], {
        apiKey: 'sk-test',
        languageModule: fr,
        storage: memoryStorage(),
        fetchImpl,
      }),
    ).rejects.toThrow(/French noun.*must include gender, number, and an indefinite article/);
  });

  it('rejects a French lexeme when the Chinese meaning is missing', async () => {
    const input: EnrichmentInput = {
      lexeme: lex('bonjour', ['hello']),
      morphology: fr.inferMorphology(lex('bonjour', ['hello'])),
    };
    const fetchImpl = vi.fn(async () =>
      mockToolResponse([
        {
          text: 'bonjour',
          pos: 'interjection',
          gender: null,
          number: null,
          article: null,
          lemma: 'bonjour',
          inflection: null,
          notes: null,
        },
      ]),
    ) as unknown as typeof fetch;

    await expect(
      enrichLexemes([input], {
        apiKey: 'sk-test',
        languageModule: fr,
        storage: memoryStorage(),
        fetchImpl,
      }),
    ).rejects.toThrow(/missing its Chinese meaning/);
  });

  it('re-enriches old French cache entries that do not contain Chinese meaning', async () => {
    const input: EnrichmentInput = {
      lexeme: lex('maison', ['house']),
      morphology: fr.inferMorphology(lex('maison', ['house'])),
    };
    const key = await __test.cacheKey(fr.code, 'maison');
    const oldEntry = {
      enrichment: {
        text: 'maison',
        pos: 'noun',
        gender: 'f',
        number: 'singular',
        article: 'une',
        lemma: 'maison',
        inflection: null,
        notes: null,
      },
      cachedAt: 123,
    };
    const storage = memoryStorage({ [key]: oldEntry });
    const fetchImpl = vi.fn(async () =>
      mockToolResponse([
        {
          text: 'maison',
          pos: 'noun',
          gender: 'f',
          number: 'singular',
          article: 'une',
          lemma: 'maison',
          inflection: null,
          notes: null,
          meaningZh: '房子',
        },
      ]),
    ) as unknown as typeof fetch;

    const [result] = await enrichLexemes([input], {
      apiKey: 'sk-test',
      languageModule: fr,
      storage,
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result?.meaningZh).toBe('房子');
  });
});

describe('enrichLexemes — validation', () => {
  it('throws when an enrichment is missing a required field', async () => {
    const fetchImpl = vi.fn(async () =>
      mockToolResponse([{ text: 'γράφω', pos: 'verb' /* no lemma */ }]),
    ) as unknown as typeof fetch;
    await expect(
      enrichLexemes([needsLlm('γράφω')], {
        apiKey: 'sk',
        languageModule: el,
        storage: memoryStorage(),
        fetchImpl,
      }),
    ).rejects.toThrow(/"γράφω".*lemma/);
  });

  it('throws when an enrichment has an invalid pos', async () => {
    const fetchImpl = vi.fn(async () =>
      mockToolResponse([{ text: 'γράφω', pos: 'gerund', lemma: 'γράφω' }]),
    ) as unknown as typeof fetch;
    await expect(
      enrichLexemes([needsLlm('γράφω')], {
        apiKey: 'sk',
        languageModule: el,
        storage: memoryStorage(),
        fetchImpl,
      }),
    ).rejects.toThrow(/invalid.*pos/);
  });

  it('throws when an enrichment has an out-of-enum article', async () => {
    const fetchImpl = vi.fn(async () =>
      mockToolResponse([
        // 'τη' is the accusative article — the schema's enum is the
        // nominative-only set {ο, η, το, οι, τα}.
        { text: 'γράφω', pos: 'noun', article: 'τη', lemma: 'γράφω' },
      ]),
    ) as unknown as typeof fetch;
    await expect(
      enrichLexemes([needsLlm('γράφω')], {
        apiKey: 'sk',
        languageModule: el,
        storage: memoryStorage(),
        fetchImpl,
      }),
    ).rejects.toThrow(/invalid article/);
  });

  it('force-nulls an out-of-enum article on a non-noun instead of throwing (the word "les")', async () => {
    // Regression: the French definite article "les" is itself a vocabulary
    // word. The model classifies it pos:"article" and echoes "les" into the
    // article field — which is NOT in fr's indefinite-only {un, une, des}.
    // The enum checks are gated on isNoun, so a non-noun's article/gender/
    // number are force-nulled rather than aborting the whole sync over a value
    // that never reaches Anki. (A NOUN with a bad article still throws — see
    // the test above.)
    const input: EnrichmentInput = {
      lexeme: lex('les', ['the']),
      morphology: {
        text: 'les',
        pos: 'unknown',
        gender: null,
        number: null,
        article: null,
        confidence: 'low',
        reason: 'no morphology rule matched',
        needsEnrichment: true,
      },
    };
    const fetchImpl = vi.fn(async () =>
      mockToolResponse([
        {
          text: 'les',
          pos: 'article',
          gender: 'm', // bogus on a non-noun → force-nulled
          number: 'plural', // ditto
          article: 'les', // out of fr's {un,une,des} → force-nulled, not thrown
          lemma: 'les',
          notes: 'plural definite article',
          meaningZh: '定冠词（复数）',
        },
      ]),
    ) as unknown as typeof fetch;
    const result = await enrichLexemes([input], {
      apiKey: 'sk',
      languageModule: fr,
      storage: memoryStorage(),
      fetchImpl,
    });
    expect(result[0]).toMatchObject({
      text: 'les',
      pos: 'article',
      gender: null,
      number: null,
      article: null,
      lemma: 'les',
      notes: 'plural definite article',
    });
  });

  it('strips article, gender, number on non-nouns even when LLM returns them', async () => {
    // Regression: DeepSeek occasionally returns e.g. `pos:"adjective",
    // article:"ο"` for μάλλινος. Without sanitization these phantom fields
    // surface in Anki as "ο μάλλινος" — the article belongs to the modified
    // noun, not to the adjective itself.
    const fetchImpl = vi.fn(async () =>
      mockToolResponse([
        {
          text: 'μάλλινος',
          pos: 'adjective',
          gender: 'm',
          number: 'singular',
          article: 'ο',
          lemma: 'μάλλινος',
          notes: 'woollen',
        },
      ]),
    ) as unknown as typeof fetch;
    const result = await enrichLexemes([needsLlm('μάλλινος')], {
      apiKey: 'sk',
      languageModule: el,
      storage: memoryStorage(),
      fetchImpl,
    });
    expect(result[0]).toMatchObject({
      text: 'μάλλινος',
      pos: 'adjective',
      gender: null,
      number: null,
      article: null,
      lemma: 'μάλλινος',
      notes: 'woollen',
    });
  });

  it('preserves gender/number/article on nouns', async () => {
    const fetchImpl = vi.fn(async () =>
      mockToolResponse([
        {
          text: 'σκύλοι',
          pos: 'noun',
          gender: 'm',
          number: 'plural',
          article: 'οι',
          lemma: 'σκύλος',
          inflection: 'plural of σκύλος',
        },
      ]),
    ) as unknown as typeof fetch;
    const result = await enrichLexemes([needsLlm('σκύλοι')], {
      apiKey: 'sk',
      languageModule: el,
      storage: memoryStorage(),
      fetchImpl,
    });
    expect(result[0]).toMatchObject({
      pos: 'noun',
      gender: 'm',
      number: 'plural',
      article: 'οι',
      lemma: 'σκύλος',
    });
  });

  it('accepts pos="article" for Greek articles like οι/η/το', async () => {
    // Regression: the LLM correctly classifies οι/τα/τον/την as `article`
    // (the precise Greek grammatical category). Before adding article to the
    // enum, validation rejected the whole batch and the sync aborted before
    // touching Anki. Sanitization still strips noun-only fields.
    const fetchImpl = vi.fn(async () =>
      mockToolResponse([
        {
          text: 'οι',
          pos: 'article',
          gender: 'm',
          number: 'plural',
          article: null,
          lemma: 'οι',
          notes: 'masc/fem nominative plural definite article',
        },
      ]),
    ) as unknown as typeof fetch;
    const result = await enrichLexemes([needsLlm('οι')], {
      apiKey: 'sk',
      languageModule: el,
      storage: memoryStorage(),
      fetchImpl,
    });
    expect(result[0]).toMatchObject({
      text: 'οι',
      pos: 'article',
      // Stripped: gender/number/article are noun-only attributes.
      gender: null,
      number: null,
      article: null,
      lemma: 'οι',
      notes: 'masc/fem nominative plural definite article',
    });
  });

  it('accepts pos="preposition" for Greek prepositions like στον/σε/από', async () => {
    // Regression (issue #7): the LLM legitimately classifies Greek function
    // words such as στον/στην/σε/από as `preposition`. Before adding it to the
    // taxonomy, a single such word threw in validateEnrichment and aborted the
    // whole batch — and thus the sync. Noun-only fields are still stripped.
    const fetchImpl = vi.fn(async () =>
      mockToolResponse([
        {
          text: 'στον',
          pos: 'preposition',
          gender: 'm',
          number: 'singular',
          article: 'ο',
          lemma: 'στον',
          notes: 'σε + τον — "to the" (masc. acc. sing.)',
        },
      ]),
    ) as unknown as typeof fetch;
    const result = await enrichLexemes([needsLlm('στον')], {
      apiKey: 'sk',
      languageModule: el,
      storage: memoryStorage(),
      fetchImpl,
    });
    expect(result[0]).toMatchObject({
      text: 'στον',
      pos: 'preposition',
      // Stripped: gender/number/article are noun-only attributes.
      gender: null,
      number: null,
      article: null,
      lemma: 'στον',
      notes: 'σε + τον — "to the" (masc. acc. sing.)',
    });
  });

  it('accepts null article (for non-nouns)', async () => {
    const fetchImpl = vi.fn(async () =>
      mockToolResponse([{ text: 'γράφω', pos: 'verb', article: null, lemma: 'γράφω' }]),
    ) as unknown as typeof fetch;
    await expect(
      enrichLexemes([needsLlm('γράφω')], {
        apiKey: 'sk',
        languageModule: el,
        storage: memoryStorage(),
        fetchImpl,
      }),
    ).resolves.toHaveLength(1);
  });

  it('throws when the response has no function tool call', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: { role: 'assistant', content: 'no tool used' },
              },
            ],
          }),
          { status: 200 },
        ),
    ) as unknown as typeof fetch;
    await expect(
      enrichLexemes([needsLlm('γράφω')], {
        apiKey: 'sk',
        languageModule: el,
        storage: memoryStorage(),
        fetchImpl,
      }),
    ).rejects.toThrow(/returned no function tool call/);
  });

  it('includes the offending function arguments when enrichments is not an array (diagnostic)', async () => {
    // Regression: when DeepSeek ignores the schema (here it wraps the result in an
    // object instead of an array), the structural error must surface WHAT came
    // back so the failure is diagnosable from the service-worker console rather
    // than an opaque "is not an array".
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      id: 'call_bad_shape',
                      type: 'function',
                      function: {
                        name: 'record_enrichments',
                        arguments: JSON.stringify({
                          enrichments: { unexpected: 'object-instead-of-array' },
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        ),
    ) as unknown as typeof fetch;
    await expect(
      enrichLexemes([needsLlm('γράφω')], {
        apiKey: 'sk',
        languageModule: el,
        storage: memoryStorage(),
        fetchImpl,
      }),
    ).rejects.toThrow(/function arguments have no enrichments array.*object-instead-of-array/s);
  });

  it('throws a specific truncation error when finish_reason=length', async () => {
    // The OpenAI-compatible response uses finish_reason="length" when the
    // completion is truncated. The truncation check must fire before parsing
    // incomplete function arguments.
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'length',
                message: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      id: 'call_truncated',
                      type: 'function',
                      function: {
                        name: 'record_enrichments',
                        arguments: JSON.stringify({
                          enrichments: [{ text: 'γράφω', pos: 'verb', lemma: 'γράφω' }],
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        ),
    ) as unknown as typeof fetch;
    await expect(
      enrichLexemes([needsLlm('γράφω')], {
        apiKey: 'sk',
        languageModule: el,
        storage: memoryStorage(),
        fetchImpl,
      }),
    ).rejects.toThrow(/DeepSeek response was truncated/);
  });
});
 
});

describe('enrichLexemes — API errors', () => {
  it('throws on HTTP 401 with the status and body excerpt', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('invalid api key', { status: 401 }),
    ) as unknown as typeof fetch;
    await expect(
      enrichLexemes([needsLlm('γράφω')], {
        apiKey: 'sk-bad',
        languageModule: el,
        storage: memoryStorage(),
        fetchImpl,
      }),
    ).rejects.toThrow(/401.*invalid api key/);
  });

  it('throws on HTTP 429 (rate limit) with the status and body excerpt', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('rate limited', { status: 429 }),
    ) as unknown as typeof fetch;
    await expect(
      enrichLexemes([needsLlm('γράφω')], {
        apiKey: 'sk',
        languageModule: el,
        storage: memoryStorage(),
        fetchImpl,
      }),
    ).rejects.toThrow(/429.*rate limited/);
  });
});

describe('enrichLexemes — text echo mismatch', () => {
  it('throws when an enrichment text does not match any input lexeme', async () => {
    const fetchImpl = vi.fn(async () =>
      mockToolResponse([
        // Note: input was 'παιδί' (final stressed iota); LLM returned an
        // un-stressed mangled form.
        { text: 'παιδι', pos: 'noun', lemma: 'παιδί' },
      ]),
    ) as unknown as typeof fetch;
    await expect(
      enrichLexemes([needsLlm('παιδί')], {
        apiKey: 'sk',
        languageModule: el,
        storage: memoryStorage(),
        fetchImpl,
      }),
    ).rejects.toThrow(/does not match any input lexeme/);
  });
});

describe('memoryStorage', () => {
  it('returns only the keys that were set', async () => {
    const s = memoryStorage({ a: 1, b: 2 });
    const r = await s.get(['a', 'c']);
    expect(r).toEqual({ a: 1 });
  });

  it('merges set() into existing data without dropping unrelated keys', async () => {
    const s = memoryStorage({ a: 1 });
    await s.set({ b: 2 });
    const r = await s.get(['a', 'b']);
    expect(r).toEqual({ a: 1, b: 2 });
  });
});

describe('chromeStorageAdapter', () => {
  it('forwards get and set calls to the supplied StorageArea', async () => {
    const get = vi.fn(async (_k: string[]) => ({ foo: 'bar' }));
    const set = vi.fn(async (_items: Record<string, unknown>) => {});
    const fakeArea = { get, set } as unknown as chrome.storage.StorageArea;
    const s: Storage = chromeStorageAdapter(fakeArea);
    expect(await s.get(['foo'])).toEqual({ foo: 'bar' });
    await s.set({ foo: 'baz' });
    expect(get).toHaveBeenCalledWith(['foo']);
    expect(set).toHaveBeenCalledWith({ foo: 'baz' });
  });
});
