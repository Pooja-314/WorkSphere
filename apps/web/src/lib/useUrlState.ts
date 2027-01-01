import { useCallback } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';

/**
 * Filters and pages live in the address bar, so a view can be reloaded, shared
 * and stepped through with the back button.
 */
export function useUrlState() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const get = useCallback((key: string): string => searchParams.get(key) ?? '', [searchParams]);

  /** Empty values are removed. Any change other than the page itself returns to page one. */
  const set = useCallback(
    (changes: Record<string, string>) => {
      const next = new URLSearchParams(searchParams.toString());
      if (!('offset' in changes)) {
        next.delete('offset');
      }
      for (const [key, value] of Object.entries(changes)) {
        if (value) next.set(key, value);
        else next.delete(key);
      }
      const query = next.toString();
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
    },
    [pathname, router, searchParams],
  );

  const offset = Math.max(0, Number.parseInt(get('offset'), 10) || 0);
  const setOffset = (value: number) => set({ offset: value > 0 ? String(value) : '' });
  return { get, set, offset, setOffset };
}

/** Builds a query string, leaving out empty values. */
export function toQuery(params: Record<string, string | number | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') query.set(key, String(value));
  }
  return query.toString();
}
