import '@fontsource-variable/figtree';
import '@fontsource-variable/gabarito';
import '@/app/global.css';
import type { Metadata } from 'next';
import { i18nProvider } from 'fumadocs-ui/i18n';
import type { ReactNode } from 'react';
import type { Lang } from '@/lib/i18n';
import { NAME, SITE, translations } from '@/lib/layout';
import { Provider } from './Provider';

export const metadata: Metadata = {
  metadataBase: new URL(SITE),
  title: { default: NAME, template: `%s | ${NAME}` },
  description: 'A scalable, modular and open-source captcha solving service: one HTTP API for reCAPTCHA v2, GeeTest v4 and Cloudflare challenges.',
  icons: '/captain.png',
  openGraph: { siteName: NAME, images: '/og.png' },
  twitter: { card: 'summary_large_image', images: '/og.png' },
};

export function Root({ lang, children }: { lang: Lang; children: ReactNode }) {
  return (
    <html lang={lang === 'en' ? 'en' : 'zh-CN'} suppressHydrationWarning>
      <body className="flex min-h-screen flex-col">
        <Provider i18n={i18nProvider(translations, lang)}>{children}</Provider>
      </body>
    </html>
  );
}
