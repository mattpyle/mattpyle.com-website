import { test } from 'node:test';

test('planted: sleeps past the budget', () => new Promise((resolve) => setTimeout(resolve, 11_000)));
