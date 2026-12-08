#!/usr/bin/env node
import { fileURLToPath } from 'node:url';

import { recordInputs } from './lib/build-inputs.mjs';

recordInputs(fileURLToPath(new URL('..', import.meta.url)));
