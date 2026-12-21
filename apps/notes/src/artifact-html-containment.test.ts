import { execFileSync } from 'node:child_process';
import { relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const WORKSPACE_ROOT = resolve(import.meta.dirname, '../../..');
const SCANNED_ROOTS = ['apps', 'packages', 'libs'];
const SANDBOX_APP = 'apps/artifact-sandbox';
const THIS_FILE = relative(WORKSPACE_ROOT, import.meta.filename);
const GIT_GREP_NO_MATCH_STATUS = 1;
// The sandbox canary sends srcdoc frames to the sandbox as attacks it must refuse.
// Pinning their count keeps any other srcdoc out of those two files.
const SANDBOX_CANARY_SRCDOC_ATTACKS: Record<string, number> = {
  'apps/notes-e2e/src/fixtures/webrtc-probes.html': 19,
  'apps/notes-e2e/src/sandbox-canary.spec.ts': 7,
};

const SANITIZED_NON_ARTIFACT_INNER_HTML_FILES = [
  'apps/notes/src/components/artifacts/SummaryViewer.tsx',
  'apps/notes/src/components/voice-note/VoiceNoteResult.tsx',
  'packages/editor/src/extensions/mermaid-block/MermaidBlockView.tsx',
  'packages/editor/src/extensions/mermaid-block/MermaidDiagramViewer.tsx',
];

function gitGrep(options: readonly string[], pattern: string): string[] {
  try {
    return execFileSync(
      'git',
      [
        'grep',
        '--untracked',
        '-i',
        '-F',
        ...options,
        pattern,
        '--',
        ...SCANNED_ROOTS,
        `:!${SANDBOX_APP}`,
        `:!${THIS_FILE}`,
      ],
      { cwd: WORKSPACE_ROOT, encoding: 'utf8' }
    )
      .split('\n')
      .filter((line) => line !== '');
  } catch (error) {
    if (
      error instanceof Error &&
      Reflect.get(error, 'status') === GIT_GREP_NO_MATCH_STATUS
    ) {
      return [];
    }
    throw error;
  }
}

function filesMentioning(pattern: string): string[] {
  return gitGrep(['-l'], pattern).sort();
}

function occurrencesByFile(pattern: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const match of gitGrep(['-o'], pattern)) {
    const path = match.slice(0, match.length - pattern.length - 1);
    counts[path] = (counts[path] ?? 0) + 1;
  }
  return counts;
}

describe('artifact HTML stays in the sandbox (G10)', () => {
  it("uses srcdoc nowhere outside the sandbox app but in the canary's attacks", () => {
    expect(occurrencesByFile('srcdoc')).toEqual(SANDBOX_CANARY_SRCDOC_ATTACKS);
  });

  it('sets inner HTML from React only in files that sanitize non-artifact HTML first', () => {
    expect(filesMentioning('dangerouslySetInnerHTML')).toEqual(
      SANITIZED_NON_ARTIFACT_INNER_HTML_FILES
    );
  });
});
