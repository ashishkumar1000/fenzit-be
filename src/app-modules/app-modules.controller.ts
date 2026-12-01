import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Put,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { AnyMember } from '../common/decorators/any-member.decorator';
import { Can } from '../common/decorators/can.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { AppModulesService } from './app-modules.service';
import {
  APP_MODULE_KEYS,
  emptyAppModuleMap,
  type AppModuleMap,
} from './app-modules.types';
import {
  AppModuleMembersQueryDto,
  SetCompanyAppModuleDto,
  SetMemberAppModuleDto,
} from './dto/app-modules.dto';

@ApiTags('App modules')
@ApiBearerAuth()
@Controller()
export class AppModulesController {
  constructor(private readonly appModules: AppModulesService) {}

  @Get('app-modules/me')
  @AnyMember()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'The signed-in person’s resolved employee-app components. The lean refresh the app calls on foreground; GET /users/me carries the same map at boot.',
  })
  @ApiOkResponse({ description: '{ modules: { [key]: boolean } }' })
  @ApiResponse({ status: 401, description: 'Missing/invalid JWT' })
  async getMine(@CurrentUser() user: RequestUser) {
    // Owners sit outside the feature (SPEC decision): their map is all true,
    // the same answer GET /users/me gives. Without this the app's foreground
    // refresh would pull the company values over the owner's boot map and
    // hide a surface they had a moment earlier.
    if (user.role === Role.COMPANY_ADMIN) {
      const modules = emptyAppModuleMap();
      for (const key of APP_MODULE_KEYS) modules[key] = true;
      return { modules };
    }
    const modules = await this.appModules.resolveForUser(
      user.tenantId,
      user.userId,
    );
    return { modules };
  }

  @Get('app-modules/settings')
  @Can('app_access.configure')
  @ApiOperation({
    summary:
      'The employee-app catalog with the company defaults, per-component override counts and the managers a Your-team change would affect',
  })
  @ApiResponse({
    status: 403,
    description: 'Not a company admin of this company',
  })
  getSettings(@CurrentUser() user: RequestUser) {
    return this.appModules.getSettings(user);
  }

  @Get('app-modules/members')
  @Can('app_access.configure')
  @ApiOperation({
    summary:
      'The configurable people of the company (owners excluded) with their own values and the resolved value per component',
  })
  listMembers(
    @CurrentUser() user: RequestUser,
    @Query() query: AppModuleMembersQueryDto,
  ) {
    return this.appModules.listMembers(user, {
      q: query.q,
      page: query.page,
      pageSize: query.pageSize,
    });
  }

  @Get('app-modules/members/:userId')
  @Can('app_access.configure')
  @ApiOperation({
    summary:
      'One person’s employee-app settings: the company value, their own value, the resolved value and who last changed it',
  })
  @ApiResponse({ status: 404, description: 'Not a member of this company' })
  getMember(
    @CurrentUser() user: RequestUser,
    @Param('userId', ParseUUIDPipe) userId: string,
  ) {
    return this.appModules.getMember(user, userId);
  }

  @Put('app-modules/global')
  @Can('app_access.configure')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Set one employee-app component for the whole company',
  })
  @ApiResponse({ status: 422, description: 'Unknown component key' })
  @ApiResponse({ status: 402, description: 'Subscription expired' })
  @ApiResponse({
    status: 403,
    description: 'Not a company admin of this company',
  })
  setGlobal(
    @CurrentUser() user: RequestUser,
    @Body() dto: SetCompanyAppModuleDto,
  ) {
    return this.appModules.setCompanyModule(user, dto.moduleKey, dto.enabled);
  }

  @Put('members/:userId/app-modules')
  @Can('app_access.configure')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Set or clear one person’s own value for one component; null clears it back to the company setting',
  })
  @ApiResponse({ status: 422, description: 'Unknown component key' })
  @ApiResponse({
    status: 400,
    description: 'NOT_AN_EMPLOYEE — the target is a company admin',
  })
  @ApiResponse({ status: 402, description: 'Subscription expired' })
  @ApiResponse({
    status: 403,
    description: 'Not a company admin of this company',
  })
  @ApiResponse({
    status: 404,
    description: 'Not a member of this company (a removed membership)',
  })
  setForMember(
    @CurrentUser() user: RequestUser,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: SetMemberAppModuleDto,
  ) {
    return this.appModules.setMemberModule(
      user,
      userId,
      dto.moduleKey,
      dto.enabled ?? null,
    );
  }
}

export type { AppModuleMap };
