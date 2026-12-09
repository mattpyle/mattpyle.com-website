const unused = (verb: string) => async (): Promise<never> => {
  throw new Error(`no ${verb} run in this test`);
};

export const CONSOLE_RESTART_STUBS = {
  commit: 'abc1234',
  behindMaster: false,
  spawnReplacement: (): void => {},
  exitProcess: (): void => {},
  runFix: unused('fix'),
  runVerify: unused('verify'),
};
