export interface ChangelogRevisionDates {
  date: Date;
  publishedAt?: Date;
  updated?: Date;
}

/**
 * The entry's revision date, or null when it has none.
 *
 * `updated` counts as a revision only when it is later than the entry's
 * publication instant (`publishedAt`, else the ship `date`). An `updated` day
 * that falls on or before publication is the day the entry was written, and
 * publishing it as `dateModified` would put a modification before publication.
 */
export function changelogRevisedOn({ date, publishedAt, updated }: ChangelogRevisionDates): Date | null {
  if (!updated) return null;
  const published = publishedAt ?? date;
  return updated.getTime() > published.getTime() ? updated : null;
}
