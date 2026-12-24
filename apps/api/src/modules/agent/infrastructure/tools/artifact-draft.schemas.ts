import { z } from 'zod';

import { HTML_ARTIFACT_REJECTION_CODES } from '@knowtis/shared-types';

const ARTIFACT_TITLE_MAX_CHARS = 120;

/** No limit on `html`: the validator names the size it refuses, while a schema failure would reach the model as an invalid call. */
export const artifactDraftInputSchema = z.object({
  noteId: z
    .string()
    .uuid()
    .toLowerCase()
    .describe('The note the artifact belongs to, from searchNotes/getNote'),
  title: z
    .string()
    .trim()
    .min(1)
    .max(ARTIFACT_TITLE_MAX_CHARS)
    .describe('A short title for the artifact'),
  html: z.string().describe('The complete HTML document'),
});

/** A draft whose taint was not recorded counts as tainted. */
export const artifactDraftResultSchema = z.object({
  draftId: z.string().uuid(),
  sizeBytes: z.number().int().nonnegative(),
  tainted: z.boolean().catch(true),
});

export const artifactDraftRefusalSchema = z.object({
  error: z.string(),
  rejection: z
    .object({
      code: z.enum(HTML_ARTIFACT_REJECTION_CODES),
      detail: z.string(),
    })
    .optional(),
});

export type ArtifactDraftResult = z.infer<typeof artifactDraftResultSchema>;
export type ArtifactDraftRefusal = z.infer<typeof artifactDraftRefusalSchema>;
