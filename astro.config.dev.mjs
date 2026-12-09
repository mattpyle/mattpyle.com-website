// @ts-check
import base from './astro.config.mjs';
import react from '@astrojs/react';
import keystatic from '@keystatic/astro';

export default {
  ...base,
  integrations: [react(), keystatic(), ...(base.integrations ?? [])],
};
