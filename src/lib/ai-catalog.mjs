export const AI_CATALOG_SPEC_VERSION = '0.9';

/**
 * @param {{ entries: unknown[] }} manifest
 */
export function aiCatalogFrom(manifest) {
  return { specVersion: AI_CATALOG_SPEC_VERSION, entries: manifest.entries };
}
