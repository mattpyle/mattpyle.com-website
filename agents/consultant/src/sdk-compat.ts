// platform: @temporalio/agent-harness 0.5.0 imports @temporalio/common/lib/time.js, which SDK 1.25 and later cannot resolve; this file redirects it to @temporalio/common/time.
import { registerHooks } from 'node:module';
import type { WorkerOptions } from '@temporalio/worker';

type BundlerOptions = NonNullable<WorkerOptions['bundlerOptions']>;

export const SHIM_WRITTEN_FOR = '0.5.0';
export const BROKEN_SPECIFIER = '@temporalio/common/lib/time.js';
export const FIXED_SPECIFIER = '@temporalio/common/time';

export function rewrite(specifier: string): string {
  return specifier === BROKEN_SPECIFIER ? FIXED_SPECIFIER : specifier;
}

let registered = false;

export function register(): void {
  if (registered) return;
  registered = true;
  registerHooks({
    resolve(specifier, context, next) {
      return next(rewrite(specifier), context);
    },
  });
}

export const bundlerOptions: BundlerOptions = {
  webpackConfigHook: (config) => {
    const resolve = (config.resolve ??= {});
    if (Array.isArray(resolve.alias)) {
      resolve.alias = [...resolve.alias, { name: BROKEN_SPECIFIER, alias: FIXED_SPECIFIER, onlyModule: true }];
    } else {
      resolve.alias = { ...(resolve.alias ?? {}), [`${BROKEN_SPECIFIER}$`]: FIXED_SPECIFIER };
    }
    return config;
  },
};

register();
