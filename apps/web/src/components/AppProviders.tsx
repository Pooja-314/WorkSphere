'use client';

import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Toaster } from '@/components/ui';
import { Tactile } from '@/components/Tactile';
import { AuthProvider, useAuth } from '@/lib/authContext';
import { QueryProvider } from '@/lib/queryClient';
import { applyTheme, currentTheme, type Theme } from '@/lib/theme';

interface ThemeContextValue {
  theme: Theme;
  toggleTheme: () => void;
}

const ThemeContext = createContext<ThemeContextValue>({
  theme: 'light',
  toggleTheme: () => {},
});

export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext);
}

/** The next person to sign in on this tab must not see anything loaded for the last one. */
export function ForgetDataOnSignOut() {
  const userId = useAuth().user?.id;
  const queryClient = useQueryClient();
  const previous = useRef(userId);
  useEffect(() => {
    if (previous.current && previous.current !== userId) {
      queryClient.clear();
    }
    previous.current = userId;
  }, [queryClient, userId]);
  return null;
}

export function AppProviders({ children }: { children: React.ReactNode }) {
  const [theme, setTheme] = useState<Theme>('light');

  // The inline script in the root layout has already set the class
  useEffect(() => setTheme(currentTheme()), []);

  const value = useMemo(
    () => ({
      theme,
      toggleTheme: () => {
        const next: Theme = theme === 'dark' ? 'light' : 'dark';
        applyTheme(next);
        setTheme(next);
      },
    }),
    [theme],
  );

  return (
    <ThemeContext.Provider value={value}>
      <QueryProvider>
        <AuthProvider>
          <ForgetDataOnSignOut />
          {children}
        </AuthProvider>
        <Toaster />
        <Tactile />
      </QueryProvider>
    </ThemeContext.Provider>
  );
}
