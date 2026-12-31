/** @param {string[][]} commands */
export function withoutBudget(commands) {
  return commands.filter(([, key]) => !String(key).startsWith('budget:'));
}
