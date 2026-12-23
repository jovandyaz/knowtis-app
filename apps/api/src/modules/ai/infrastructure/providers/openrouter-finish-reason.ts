import type { LanguageModelMiddleware } from 'ai';

type StreamResult = Awaited<
  ReturnType<NonNullable<LanguageModelMiddleware['wrapStream']>>
>;
type StreamPart =
  StreamResult['stream'] extends ReadableStream<infer Part> ? Part : never;
type FinishReason = Extract<StreamPart, { type: 'finish' }>['finishReason'];

const RAW_ERROR = 'error';

function failedFinishReason({ unified, raw }: FinishReason): FinishReason {
  if (raw === RAW_ERROR) {
    return { unified: 'error', raw };
  }
  const cut =
    raw === undefined && (unified === 'other' || unified === 'tool-calls');
  return cut ? { unified: 'interrupted', raw } : { unified, raw };
}

/**
 * Restores the failures `@openrouter/ai-sdk-provider@3.0.0` hides when it closes a
 * stream: one cut before its finish reason ends as `other`, or as `tool-calls` with
 * unfinished arguments replaced by `{}`, and a finish reason of `error` ends the
 * same way. Fixed here because the SDK runs a step's tools on `tool-calls`.
 */
export const openRouterFinishReasonMiddleware: LanguageModelMiddleware = {
  wrapStream: async ({ doStream }) => {
    const { stream, ...rest } = await doStream();
    return {
      ...rest,
      stream: stream.pipeThrough(
        new TransformStream<StreamPart, StreamPart>({
          transform(part, controller) {
            controller.enqueue(
              part.type === 'finish'
                ? {
                    ...part,
                    finishReason: failedFinishReason(part.finishReason),
                  }
                : part
            );
          },
        })
      ),
    };
  },
};
