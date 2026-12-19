import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { WorkflowService } from './workflow.service';
import { JobsService } from './jobs.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';

const TECH: RequestUser = {
  userId: 'tech-1',
  tenantId: 'tenant-uuid',
  role: Role.EMPLOYEE,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const JOB_ID = 'job-uuid';

const STEPS = [
  {
    key: 'on_my_way',
    label: 'On My Way',
    requires_photo: false,
    requires_signature: false,
    requires_location: true,
    sets_status: 'in_progress',
    advances_on: null,
  },
  {
    key: 'arrived',
    label: 'Arrived',
    requires_photo: false,
    requires_signature: false,
    requires_location: true,
    sets_status: null,
    advances_on: null,
  },
];

const GATE_ROW = {
  id: JOB_ID,
  tenant_id: 'tenant-uuid',
  status: 'scheduled',
  current_step: 'arrived',
  workflow_template_version: 1,
  technician_id: 'tech-1',
  workflow_templates: { version: 1, steps: STEPS },
};

const FULL_ROW = { ...GATE_ROW, job_number: 'JB-0001' };

function singleChain(result: unknown) {
  const single = jest.fn().mockResolvedValue(result);
  const eq2 = jest.fn().mockReturnValue({ single });
  const eq1 = jest.fn().mockReturnValue({ eq: eq2 });
  return { select: jest.fn().mockReturnValue({ eq: eq1 }) };
}

function makeService(refetchResult: { data: unknown; error: unknown }) {
  let call = 0;
  const from = jest.fn((table: string) => {
    if (table !== 'jobs') throw new Error(`unexpected table ${table}`);
    call += 1;
    return call === 1
      ? singleChain({ data: GATE_ROW, error: null })
      : singleChain(refetchResult);
  });
  const factory = {
    createAdmin: jest.fn(() => ({ from })),
  } as unknown as SupabaseClientFactory;
  const mapped = { id: JOB_ID, jobNumber: 'JB-0001', currentStep: 'arrived' };
  const toResponse = jest.fn().mockReturnValue(mapped);
  const jobsService = { toResponse } as unknown as JobsService;
  const service = new WorkflowService(factory, jobsService);
  return { service, toResponse };
}

describe('WorkflowService — same-step replay (no-op advance)', () => {
  it('returns the re-fetched job mapped to the API shape without calling the RPC', async () => {
    const { service, toResponse } = makeService({
      data: FULL_ROW,
      error: null,
    });

    const result = await service.advanceWorkflowStep(TECH, JOB_ID, {
      step: 'arrived',
    } as never);

    expect(result).toEqual({
      id: JOB_ID,
      jobNumber: 'JB-0001',
      currentStep: 'arrived',
    });
    expect(toResponse).toHaveBeenCalledWith(FULL_ROW);
  });

  it('answers 404 when the replay re-fetch finds no row', async () => {
    const { service } = makeService({
      data: null,
      error: { code: 'PGRST116' },
    });

    await expect(
      service.advanceWorkflowStep(TECH, JOB_ID, { step: 'arrived' } as never),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('still refuses an employee who does not own the job before any replay', async () => {
    const from = jest.fn(() =>
      singleChain({
        data: { ...GATE_ROW, technician_id: 'someone-else' },
        error: null,
      }),
    );
    const factory = {
      createAdmin: jest.fn(() => ({ from })),
    } as unknown as SupabaseClientFactory;
    const service = new WorkflowService(factory, {
      toResponse: jest.fn(),
    } as unknown as JobsService);

    await expect(
      service.advanceWorkflowStep(TECH, JOB_ID, { step: 'arrived' } as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
