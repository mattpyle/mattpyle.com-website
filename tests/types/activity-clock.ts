import { buildActivity } from '../../src/lib/activity-summary.mjs';
import { readAgentTraffic } from '../../src/lib/agent-traffic.mjs';

export function everyActivityReadTakesTheRenderClock(): void {
  // @ts-expect-error buildActivity has no clock of its own; pass the render's one Date.
  buildActivity([]);
  // @ts-expect-error readAgentTraffic has no clock of its own; pass the render's one Date.
  void readAgentTraffic({});
  buildActivity([], new Date());
  void readAgentTraffic({ now: new Date() });
}
