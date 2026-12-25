import type { Metadata } from 'next';
import React from 'react';
import '@fontsource-variable/public-sans/index.css';
import { AppProviders } from '@/components/AppProviders';
import { THEME_STORAGE_KEY } from '@/lib/theme';
import './globals.css';

export const metadata: Metadata = {
  title: { default: 'WorkSphere', template: '%s · WorkSphere' },
  description: 'Projects, tasks and automation for teams that work across organizations.',
};

/** Runs before first paint so a saved or system theme never flashes the wrong colours. */
const applyThemeScript = `try{var t=localStorage.getItem('${THEME_STORAGE_KEY}');if(t==='dark'||(t!=='light'&&matchMedia('(prefers-color-scheme: dark)').matches))document.documentElement.classList.add('dark')}catch(e){}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: applyThemeScript }} />
      </head>
      <body className="min-h-screen">
        <a
          href="#main-content"
          className="sr-only rounded bg-ink px-4 py-2 font-medium text-canvas focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50"
        >
          Skip to main content
        </a>
        <AppProviders>{children}</AppProviders>
      </body>
    </html>
  );
}
