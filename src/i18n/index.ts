import en from './en.json';
import da from './da.json';

// To add a language: create src/i18n/<code>.json with the same keys, import it here,
// and add the code to i18n.locales in astro.config.mjs. Missing keys fall back to English.
export const messages = { en, da } as const;
export type Locale = keyof typeof messages;
export const locales = Object.keys(messages) as Locale[];

export function t(locale: Locale, key: keyof typeof en, vars: Record<string, string | number> = {}) {
  const raw = (messages[locale] as Record<string, string>)[key] ?? en[key] ?? key;
  return raw.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? `{${k}}`));
}
