// @ts-check
import { defineConfig } from 'astro/config';

// GitHub Pages serves a project site under /<repo>/. Override with SITE_BASE=/ for a custom domain.
const base = process.env.SITE_BASE ?? '/sleeper-atlas';
const site = process.env.SITE_URL ?? undefined;

export default defineConfig({
  site,
  base,
  trailingSlash: 'always',
  i18n: {
    // Add a language: add its code here and a file in src/i18n/<code>.json. Nothing else.
    locales: ['en', 'da'],
    defaultLocale: 'en',
    routing: { prefixDefaultLocale: true, redirectToDefaultLocale: false },
  },
});
