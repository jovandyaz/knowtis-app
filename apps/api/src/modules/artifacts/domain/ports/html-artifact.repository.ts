import type { Result } from 'neverthrow';

import type {
  HtmlArtifactVersion,
  HtmlArtifactVersionSummary,
  SharedHtmlArtifactVersion,
} from '@knowtis/shared-types';

import type { ArtifactDomainError } from '../errors/artifact.errors';

export interface NewHtmlVersion {
  html: string;
  sizeBytes: number;
  sha256: string;
  tainted: boolean;
  model: string | null;
  conversationId: string;
  turnId: string | null;
}

export interface SavedHtmlArtifact {
  artifactId: string;
  version: number;
}

export interface HtmlArtifactRepository {
  create(
    artifact: { userId: string; sourceNoteId: string; title: string },
    version: NewHtmlVersion
  ): Promise<Result<SavedHtmlArtifact, ArtifactDomainError>>;
  /** Makes the version current. Reuses a stored version with the same HTML unless that would drop the draft's taint. */
  addVersion(
    artifactId: string,
    version: NewHtmlVersion
  ): Promise<Result<SavedHtmlArtifact, ArtifactDomainError>>;
  setCurrentVersion(
    artifactId: string,
    version: number
  ): Promise<Result<SavedHtmlArtifact, ArtifactDomainError>>;
  listVersions(
    artifactId: string,
    range: { offset: number; limit: number }
  ): Promise<{ items: HtmlArtifactVersionSummary[]; total: number }>;
  findVersion(
    artifactId: string,
    version: number
  ): Promise<HtmlArtifactVersion | null>;
  findCurrentVersions(
    artifactIds: string[]
  ): Promise<Map<string, SharedHtmlArtifactVersion>>;
}

export const HTML_ARTIFACT_REPOSITORY = Symbol('HTML_ARTIFACT_REPOSITORY');
