/** Only same-site paths, so a crafted link cannot send someone elsewhere after sign-in. */
export function safeNextPath(raw: string | null | undefined): string {
  if (!raw || !raw.startsWith('/')) return '/dashboard';
  try {
    const url = new URL(raw, 'http://worksphere.invalid');
    if (url.origin !== 'http://worksphere.invalid') return '/dashboard';
    // "/.//evil.com" tidies up to "//evil.com", which a browser reads as another site
    if (url.pathname.startsWith('//')) return '/dashboard';
    return `${url.pathname}${url.search}`;
  } catch {
    return '/dashboard';
  }
}
