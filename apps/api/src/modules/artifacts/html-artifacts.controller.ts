import { CurrentUser, JwtAuthGuard } from '@jovandyaz/auth-nestjs';
import type { RequestUser } from '@jovandyaz/auth/server';
import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { FEATURE_FLAG_KEYS } from '@knowtis/shared-types';

import { unwrapOrThrow } from '../../core/http/unwrap-or-throw';
import {
  DEFAULT_LIMIT,
  DEFAULT_PAGE,
} from '../../core/pagination/pagination.constants';
import {
  FeatureFlagGuard,
  RequireFeatureFlag,
} from '../feature-flags/feature-flag.guard';
import { SaveHtmlArtifactHandler } from './application/commands/save-html-artifact.handler';
import { SetCurrentHtmlVersionHandler } from './application/commands/set-current-html-version.handler';
import { GetHtmlArtifactVersionHandler } from './application/queries/get-html-artifact-version.handler';
import { ARTIFACT_ERROR_STATUS_MAP } from './artifact-error-status.map';
import {
  HtmlArtifactVersionParamsDto,
  HtmlArtifactVersionsQueryDto,
  SaveHtmlArtifactDto,
  SetCurrentVersionDto,
} from './dto/artifacts.dto';

@ApiTags('Artifacts - HTML')
@ApiBearerAuth()
@Controller()
@UseGuards(JwtAuthGuard, FeatureFlagGuard)
@RequireFeatureFlag(FEATURE_FLAG_KEYS.AI_ENABLED)
export class HtmlArtifactsController {
  constructor(
    private readonly saveHandler: SaveHtmlArtifactHandler,
    private readonly setCurrentVersionHandler: SetCurrentHtmlVersionHandler,
    private readonly versionHandler: GetHtmlArtifactVersionHandler
  ) {}

  @ApiOperation({ summary: 'Save a copilot draft as a new HTML artifact' })
  @RequireFeatureFlag(FEATURE_FLAG_KEYS.HTML_ARTIFACTS)
  @Post('notes/:noteId/artifacts/html')
  async create(
    @Param('noteId', ParseUUIDPipe) noteId: string,
    @CurrentUser() user: RequestUser,
    @Body() dto: SaveHtmlArtifactDto
  ) {
    const result = await this.saveHandler.execute({
      userId: user.id,
      noteId,
      conversationId: dto.conversationId,
      draftId: dto.draftId,
    });
    return unwrapOrThrow(result, ARTIFACT_ERROR_STATUS_MAP);
  }

  @ApiOperation({ summary: 'Save a copilot draft as a new version' })
  @RequireFeatureFlag(FEATURE_FLAG_KEYS.HTML_ARTIFACTS)
  @Post('artifacts/:id/versions')
  async addVersion(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: RequestUser,
    @Body() dto: SaveHtmlArtifactDto
  ) {
    const result = await this.saveHandler.execute({
      userId: user.id,
      artifactId: id,
      conversationId: dto.conversationId,
      draftId: dto.draftId,
    });
    return unwrapOrThrow(result, ARTIFACT_ERROR_STATUS_MAP);
  }

  @ApiOperation({ summary: 'List the versions of an HTML artifact' })
  @Get('artifacts/:id/versions')
  async listVersions(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: RequestUser,
    @Query() query: HtmlArtifactVersionsQueryDto
  ) {
    const result = await this.versionHandler.list({
      artifactId: id,
      userId: user.id,
      page: query.page ?? DEFAULT_PAGE,
      limit: query.limit ?? DEFAULT_LIMIT,
    });
    return unwrapOrThrow(result, ARTIFACT_ERROR_STATUS_MAP);
  }

  @ApiOperation({ summary: 'Get one version of an HTML artifact' })
  @Get('artifacts/:id/versions/:version')
  async getVersion(
    @Param() params: HtmlArtifactVersionParamsDto,
    @CurrentUser() user: RequestUser
  ) {
    const result = await this.versionHandler.execute({
      artifactId: params.id,
      userId: user.id,
      version: params.version,
    });
    return unwrapOrThrow(result, ARTIFACT_ERROR_STATUS_MAP);
  }

  @ApiOperation({ summary: 'Choose the version an HTML artifact shows' })
  @Patch('artifacts/:id')
  async setCurrentVersion(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: RequestUser,
    @Body() dto: SetCurrentVersionDto
  ) {
    const result = await this.setCurrentVersionHandler.execute({
      artifactId: id,
      userId: user.id,
      version: dto.currentVersion,
    });
    return unwrapOrThrow(result, ARTIFACT_ERROR_STATUS_MAP);
  }
}
