import { execFileSync } from 'node:child_process';
import { relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const WORKSPACE_ROOT = resolve(import.meta.dirname, '../../..');
const SCANNED_ROOTS = ['apps', 'packages', 'libs'];
const SANDBOX_APP = 'apps/artifact-sandbox';
const THIS_FILE = relative(WORKSPACE_ROOT, import.meta.filename);
const GIT_GREP_NO_MATCH_STATUS = 1;

const SANITIZED_NON_ARTIFACT_INNER_HTML_FILES = [
  'apps/notes/src/components/artifacts/SummaryViewer.tsx',
  'apps/notes/src/components/voice-note/VoiceNoteResult.tsx',
  'packages/editor/src/extensions/mermaid-block/MermaidBlockView.tsx',
  'packages/editor/src/extensions/mermaid-block/MermaidDiagramViewer.tsx',
];

function filesMentioning(pattern: string): string[] {
  try {
    return execFileSync(
      'git',
      [
        'grep',
        '--untracked',
        '-l',
        '-i',
        '-F',
        pattern,
        '--',
        ...SCANNED_ROOTS,
        `:!${SANDBOX_APP}`,
        `:!${THIS_FILE}`,
      ],
      { cwd: WORKSPACE_ROOT, encoding: 'utf8' }
    )
      .split('\n')
      .filter((path) => path !== '')
      .sort();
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

describe('artifact HTML stays in the sandbox (G10)', () => {
  it('uses srcdoc nowhere outside the sandbox app', () => {
    expect(filesMentioning('srcdoc')).toEqual([]);
  });

  it('sets inner HTML from React only in files that sanitize non-artifact HTML first', () => {
    expect(filesMentioning('dangerouslySetInnerHTML')).toEqual(
      SANITIZED_NON_ARTIFACT_INNER_HTML_FILES
    );
  });
});
