import type { Metadata } from 'next';
import React from 'react';
import '@fontsource-variable/archivo/wdth.css';
import { AppProviders } from '@/components/AppProviders';
import { THEME_STORAGE_KEY } from '@/lib/theme';
import './globals.css';

export const metadata: Metadata = {
  title: { default: 'WorkSphere', template: '%s · WorkSphere' },
  description: 'Projects, tasks and automation for teams that work across organizations.',
};

/**
 * Midnight is in the HTML itself, so it needs no script. This runs before first paint and only steps
 * in for someone who chose Daylight, so neither theme ever flashes the other.
 */
const applyThemeScript = `try{if(localStorage.getItem('${THEME_STORAGE_KEY}')==='light')document.documentElement.classList.remove('dark')}catch(e){}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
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
