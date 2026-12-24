import { patched as realPatched, proxySinks, type Sinks } from 'steward-real-temporal-workflow';

export * from 'steward-real-temporal-workflow';

export interface PatchAnswerSinks extends Sinks {
  patchAnswers: { answer(id: string, value: boolean): void };
}

const { patchAnswers } = proxySinks<PatchAnswerSinks>();

export function patched(patchId: string): boolean {
  const value = realPatched(patchId);
  patchAnswers.answer(patchId, value);
  return value;
}
