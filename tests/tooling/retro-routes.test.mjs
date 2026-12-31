import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectRoutes } from '../../scripts/lib/retro-routes.mjs';

test('a route can be named with or without its leading slash', () => {
  assert.deepEqual(selectRoutes('activity, /steward'), { routes: ['/activity', '/steward'], unknown: [] });
});

test('a route that is not in the list is reported as it was typed', () => {
  assert.deepEqual(selectRoutes('C:/Program Files/Git/activity,activity,nope').unknown, ['C:/Program Files/Git/activity', 'nope']);
});
