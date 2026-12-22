export {
  ApiClientError,
  HttpClient,
  httpClient,
  isAnonymousNoteLimitError,
  isClientError,
  isEmailNotVerifiedError,
  retryAfterMsOf,
  type FieldError,
  type IHttpClient,
  type TokenProvider,
} from './lib/http-client';

export {
  notesApi,
  type NoteWithAccess,
  type NoteDetail,
  type NoteCounts,
  type SupertagCatalog,
} from './lib/notes.api';

export { organizationApi } from './lib/organization.api';
export { tagsApi, type UpdateTagInput } from './lib/tags.api';

export { aiClient, AIClient } from './lib/ai.client';
export type {
  AICompletePayload,
  AIErrorPayload,
  AIStreamHandle,
  AuthRefreshHandler,
} from './lib/ai.client';

export {
  agentClient,
  AgentClient,
  isDecisionNotTaken,
} from './lib/agent.client';
export type {
  AgentSource,
  WebSource,
  AgentChunkPayload,
  AgentThinkingPayload,
  AgentDonePayload,
  AgentErrorPayload,
  AgentSendOptions,
  AgentStreamCallbacks,
  AgentStreamHandle,
  AgentProposalPayload,
  AgentCommittedPayload,
  AgentTurnSettledPayload,
} from './lib/agent.client';

export { resolveWsBaseUrl } from './lib/ws-url';

export {
  markSessionOwnerChange,
  refreshSessionTokens,
  replaceSession,
  rotateSessionTokens,
  withSameSessionOwner,
  withSessionLock,
  type ConfirmSessionOwner,
  type RefreshTokenVault,
  type SessionRequest,
  type SessionTask,
} from './lib/session-refresh';

export {
  isSignOutRequested,
  requestSignOut,
  settleSignOut,
} from './lib/sign-out-request';

export {
  classifyRefreshFailure,
  type RefreshFailure,
} from './lib/refresh-failure';

export { createTokenRefreshPolicy } from './lib/token-refresh-policy';
export type {
  RefreshOutcome,
  TokenRefreshPolicy,
  TokenRefreshHandlers,
} from './lib/token-refresh-policy';

export {
  usersApi,
  type UserProfile,
  type UpdateProfileInput,
} from './lib/users.api';

export {
  mcpKeysApi,
  type McpApiKey,
  type CreateMcpKeyInput,
  type CreateMcpKeyResponse,
} from './lib/mcp-keys.api';

export { oauthApi } from './lib/oauth.api';

export {
  artifactsApi,
  type GenerateArtifactInput,
  type ReviewCardInput,
  type SubmitQuizInput,
} from './lib/artifacts.api';

export {
  imagesApi,
  type UploadImageArgs,
  type UploadImageResponse,
} from './lib/images.api';

export { aiModelsApi } from './lib/ai-models.api';
export { aiQuotaApi } from './lib/ai-quota.api';
export { aiKeysApi } from './lib/ai-keys.api';

export {
  conversationsApi,
  type ConversationPageRequest,
} from './lib/conversations.api';

export { memoriesApi } from './lib/memories.api';
