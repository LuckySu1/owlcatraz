import { describe, expect, it } from 'vitest';
import {
  SUPPORTED_LANGUAGES,
  getLanguageModule,
  isSupportedLanguage,
  resolveDeckName,
} from '../src/lib/lang/registry';

describe('language registry', () => {
  it('lists the registered Greek and French courses', () => {
    expect(SUPPORTED_LANGUAGES).toContain('el');
    expect(SUPPORTED_LANGUAGES).toContain('fr');
    expect(isSupportedLanguage('el')).toBe(true);
    expect(isSupportedLanguage('fr')).toBe(true);
    expect(isSupportedLanguage('es')).toBe(false);
  });

  it('returns the selected language module and rejects unknown codes', () => {
    expect(getLanguageModule('fr').defaultDeckName).toBe('Duolingo::French');
    expect(getLanguageModule('el').defaultDeckName).toBe('Duolingo::Greek');
    expect(() => getLanguageModule('es')).toThrow(/Unsupported language "es"/);
  });

  it('prefers a custom deck name and falls back to the language default', () => {
    expect(resolveDeckName({ fr: 'My French Words' }, 'fr')).toBe('My French Words');
    expect(resolveDeckName({}, 'fr')).toBe('Duolingo::French');
    expect(resolveDeckName({ fr: '' }, 'fr')).toBe('Duolingo::French');
  });
});
