export function readOnlyKeyRefusal(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = env.TEMPORAL_API_KEY ?? '';
  const readOnly = env.TEMPORAL_READ_ONLY_API_KEY ?? '';
  if (key === '' || readOnly === '' || key !== readOnly) return null;
  return (
    'Refusing to start: TEMPORAL_API_KEY is set to the same value as TEMPORAL_READ_ONLY_API_KEY, ' +
    'so a worker started here would connect with the read-only key and die on its first poll with ' +
    'PermissionDenied. Clear TEMPORAL_API_KEY in this shell (PowerShell: ' +
    '`Remove-Item Env:TEMPORAL_API_KEY`) so Steward reads the full key from agents/steward/.env, ' +
    'then run the command again.'
  );
}
