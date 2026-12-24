import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';

import { AIModule } from '../ai/ai.module';
import { DRAFT_READER } from '../artifacts/domain/ports/draft-reader';
import { AuthorizationModule } from '../authorization/authorization.module';
import { FeatureFlagsModule } from '../feature-flags/feature-flags.module';
import { NotesModule } from '../notes/notes.module';
import { UsersModule } from '../users/users.module';
import { ShutdownDrainModule } from '../websocket/shutdown-drain.module';
import { AgentGateway } from './agent.gateway';
import { ApproveMutationHandler } from './application/approve-mutation.handler';
import { EditMemoryHandler } from './application/edit-memory.handler';
import { ExtractMemoriesHandler } from './application/extract-memories.handler';
import { InjectionGuardService } from './application/injection-guard.service';
import { RejectMutationHandler } from './application/reject-mutation.handler';
import { RunAgentTurnHandler } from './application/run-agent-turn.handler';
import { ConversationController } from './conversation.controller';
import { AGENT_ORCHESTRATOR } from './domain/ports/agent-orchestrator.port';
import { CONVERSATION_REPOSITORY } from './domain/ports/conversation.repository';
import { MEMORY_REPOSITORY } from './domain/ports/memory.repository';
import { NOTE_EMBEDDING_REPOSITORY } from './domain/ports/note-embedding.repository';
import { NOTE_EXPOSURE_REPOSITORY } from './domain/ports/note-exposure.repository';
import { PENDING_MUTATION_STORE } from './domain/ports/pending-mutation.store';
import { RETRIEVAL_PORT } from './domain/ports/retrieval.port';
import { AgentHealthReportTask } from './infrastructure/health/agent-health-report.task';
import { AgentHealthQueries } from './infrastructure/health/agent-health.queries';
import { MemoryExtractionTask } from './infrastructure/memory/memory-extraction.task';
import { AgentToolRegistry } from './infrastructure/orchestrator/agent-tool.registry';
import { AiSdkAgentOrchestrator } from './infrastructure/orchestrator/ai-sdk-agent.orchestrator';
import { MutationProposalBuilder } from './infrastructure/orchestrator/mutation-proposal.builder';
import { RedisPendingMutationStore } from './infrastructure/pending/redis-pending-mutation.store';
import { DrizzleConversationRepository } from './infrastructure/persistence/drizzle-conversation.repository';
import { DrizzleMemoryRepository } from './infrastructure/persistence/drizzle-memory.repository';
import { DrizzleNoteExposureRepository } from './infrastructure/persistence/drizzle-note-exposure.repository';
import { MessagePartsDraftReader } from './infrastructure/persistence/message-parts-draft.reader';
import { DrizzleNoteEmbeddingRepository } from './infrastructure/retrieval/drizzle-note-embedding.repository';
import { EmbeddingReconcileTask } from './infrastructure/retrieval/embedding-reconcile.task';
import { HybridRetrievalAdapter } from './infrastructure/retrieval/hybrid-retrieval.adapter';
import { KeywordRetrievalAdapter } from './infrastructure/retrieval/keyword-retrieval.adapter';
import {
  AGENT_TOOL_GROUPS,
  type AgentToolGroup,
} from './infrastructure/tools/agent-tool';
import { ArtifactToolGroup } from './infrastructure/tools/artifact.tool-group';
import { NoteMutateToolGroup } from './infrastructure/tools/note-mutate.tool-group';
import { NoteReadToolGroup } from './infrastructure/tools/note-read.tool-group';
import { WebToolGroup } from './infrastructure/tools/web.tool-group';
import { TurnClaimService } from './infrastructure/turn-claim/turn-claim.service';
import { MemoryController } from './memory.controller';

@Module({
  imports: [
    AIModule,
    NotesModule,
    UsersModule,
    AuthorizationModule,
    FeatureFlagsModule,
    ShutdownDrainModule,
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        secret: configService.getOrThrow('JWT_SECRET'),
        verifyOptions: { algorithms: ['HS256'] },
      }),
    }),
  ],
  controllers: [ConversationController, MemoryController],
  providers: [
    KeywordRetrievalAdapter,
    HybridRetrievalAdapter,
    { provide: RETRIEVAL_PORT, useExisting: HybridRetrievalAdapter },
    { provide: AGENT_ORCHESTRATOR, useClass: AiSdkAgentOrchestrator },
    { provide: PENDING_MUTATION_STORE, useClass: RedisPendingMutationStore },
    {
      provide: NOTE_EMBEDDING_REPOSITORY,
      useClass: DrizzleNoteEmbeddingRepository,
    },
    {
      provide: CONVERSATION_REPOSITORY,
      useClass: DrizzleConversationRepository,
    },
    { provide: MEMORY_REPOSITORY, useClass: DrizzleMemoryRepository },
    {
      provide: NOTE_EXPOSURE_REPOSITORY,
      useClass: DrizzleNoteExposureRepository,
    },
    MessagePartsDraftReader,
    { provide: DRAFT_READER, useExisting: MessagePartsDraftReader },
    EmbeddingReconcileTask,
    EditMemoryHandler,
    ExtractMemoriesHandler,
    MemoryExtractionTask,
    AgentHealthQueries,
    AgentHealthReportTask,
    InjectionGuardService,
    NoteReadToolGroup,
    NoteMutateToolGroup,
    WebToolGroup,
    ArtifactToolGroup,
    {
      provide: AGENT_TOOL_GROUPS,
      useFactory: (...groups: AgentToolGroup[]): AgentToolGroup[] => groups,
      inject: [
        NoteReadToolGroup,
        NoteMutateToolGroup,
        WebToolGroup,
        ArtifactToolGroup,
      ],
    },
    AgentToolRegistry,
    MutationProposalBuilder,
    ApproveMutationHandler,
    RejectMutationHandler,
    RunAgentTurnHandler,
    TurnClaimService,
    AgentGateway,
  ],
  exports: [RETRIEVAL_PORT, DRAFT_READER],
})
export class AgentModule {}
