import { describe, expect, it } from 'vitest';

import { FEATURE_FLAG_KEYS } from './feature-flags.types';

describe('feature flag keys', () => {
  it('ships only kill switches: all of AI, and html artifacts', () => {
    expect(FEATURE_FLAG_KEYS).toEqual({
      AI_ENABLED: 'ai_enabled',
      HTML_ARTIFACTS: 'html_artifacts',
    });
  });
});
