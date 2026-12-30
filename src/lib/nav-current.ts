// platform: the Astro dev server serves the slash-less URL as it is; production's middleware redirects it.
function withTrailingSlash(pathname: string): string {
  return pathname.endsWith('/') ? pathname : `${pathname}/`;
}

export function isActive(pathname: string, href: string): boolean {
  const path = withTrailingSlash(pathname);
  return href === '/' ? path === '/' : path.startsWith(href);
}

export function ariaCurrent(pathname: string, href: string): 'page' | 'true' | undefined {
  if (!isActive(pathname, href)) return undefined;
  return withTrailingSlash(pathname) === href ? 'page' : 'true';
}
