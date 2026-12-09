import { installFakeGitHub } from './fake-github.js';

installFakeGitHub({ seed: JSON.parse(process.env.STEWARD_FAKE_GITHUB_SEED ?? '{}'), defaultBranch: 'main' });
