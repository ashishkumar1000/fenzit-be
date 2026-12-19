import 'reflect-metadata';
import { HttpStatus } from '@nestjs/common';
import { JobsController } from './jobs.controller';
import { JobsService } from './jobs.service';
import { WorkflowService } from './workflow.service';
import { AttachmentsService } from './attachments.service';
import { AttachmentReportsService } from './attachment-reports.service';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { CAN_KEY } from '../common/decorators/can.decorator';

const USER: RequestUser = {
  userId: 'owner-uuid',
  tenantId: 'tenant-uuid',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const JOB_ID = '11111111-1111-4111-8111-111111111111';
const UPLOAD_ID = '22222222-2222-4222-8222-222222222222';
const ATTACHMENT_ID = '33333333-3333-4333-8333-333333333333';

function build(services: {
  jobs?: Partial<JobsService>;
  workflow?: Partial<WorkflowService>;
  attachments?: Partial<AttachmentsService>;
  reports?: Partial<AttachmentReportsService>;
}) {
  return new JobsController(
    services.jobs as JobsService,
    services.workflow as WorkflowService,
    services.attachments as AttachmentsService,
    services.reports as AttachmentReportsService,
  );
}

describe('JobsController', () => {
  it('createJob delegates the caller and body to JobsService', async () => {
    const createJob = jest.fn().mockResolvedValue({ id: JOB_ID });
    const controller = build({ jobs: { createJob } });
    const dto = { customerId: 'c', serviceLocation: 'Loc' };

    await expect(controller.createJob(USER, dto as never)).resolves.toEqual({
      id: JOB_ID,
    });
    expect(createJob).toHaveBeenCalledWith(USER, dto);
    expect(
      Reflect.getMetadata(CAN_KEY, JobsController.prototype.createJob),
    ).toEqual(['job.write', 'job.create_own']);
  });

  it('listJobs delegates the caller and query', async () => {
    const listJobs = jest.fn().mockResolvedValue({ data: [] });
    const controller = build({ jobs: { listJobs } });
    const query = { scope: 'today' };

    await expect(controller.listJobs(USER, query as never)).resolves.toEqual({
      data: [],
    });
    expect(listJobs).toHaveBeenCalledWith(USER, query);
  });

  it('jobsPage delegates the caller and paging query', async () => {
    const getJobsPage = jest.fn().mockResolvedValue({ data: [], total: 0 });
    const controller = build({ jobs: { getJobsPage } });
    const query = { page: 2, status: 'scheduled' };

    await expect(controller.jobsPage(USER, query as never)).resolves.toEqual({
      data: [],
      total: 0,
    });
    expect(getJobsPage).toHaveBeenCalledWith(USER, query);
  });

  it('getJobDetail delegates the caller and id', async () => {
    const getJobDetail = jest.fn().mockResolvedValue({ id: JOB_ID });
    const controller = build({ jobs: { getJobDetail } });

    await expect(controller.getJobDetail(USER, JOB_ID)).resolves.toEqual({
      id: JOB_ID,
    });
    expect(getJobDetail).toHaveBeenCalledWith(USER, JOB_ID);
  });

  it('decidePendingJob delegates the caller, id and decision dto', async () => {
    const decidePendingJob = jest.fn().mockResolvedValue({ id: JOB_ID });
    const controller = build({ jobs: { decidePendingJob } });
    const dto = { decision: 'approve' };

    await expect(
      controller.decidePendingJob(USER, JOB_ID, dto as never),
    ).resolves.toEqual({ id: JOB_ID });
    expect(decidePendingJob).toHaveBeenCalledWith(USER, JOB_ID, dto);
  });

  it('updateJob delegates the caller, id and body', async () => {
    const updateJob = jest.fn().mockResolvedValue({ id: JOB_ID });
    const controller = build({ jobs: { updateJob } });
    const dto = { description: 'Updated' };

    await expect(
      controller.updateJob(USER, JOB_ID, dto as never),
    ).resolves.toEqual({ id: JOB_ID });
    expect(updateJob).toHaveBeenCalledWith(USER, JOB_ID, dto);
  });

  it('advanceWorkflow delegates the caller, id and step dto', async () => {
    const advanceWorkflowStep = jest.fn().mockResolvedValue({ id: JOB_ID });
    const controller = build({ workflow: { advanceWorkflowStep } });
    const dto = { step: 'arrived' };

    await expect(
      controller.advanceWorkflow(USER, JOB_ID, dto as never),
    ).resolves.toEqual({ id: JOB_ID });
    expect(advanceWorkflowStep).toHaveBeenCalledWith(USER, JOB_ID, dto);
  });

  it('uploadAttachment delegates the caller, job id and upload dto', async () => {
    const requestUpload = jest.fn().mockResolvedValue({ uploadId: UPLOAD_ID });
    const controller = build({ attachments: { requestUpload } });
    const dto = { filename: 'a.jpg', mimeType: 'image/jpeg' };

    await expect(
      controller.uploadAttachment(USER, JOB_ID, dto as never),
    ).resolves.toEqual({ uploadId: UPLOAD_ID });
    expect(requestUpload).toHaveBeenCalledWith(USER, JOB_ID, dto);
  });

  it('confirmUpload delegates the caller, job id, upload id and body', async () => {
    const confirmUpload = jest.fn().mockResolvedValue({ id: ATTACHMENT_ID });
    const controller = build({ attachments: { confirmUpload } });
    const dto = { sizeBytes: 1024 };

    await expect(
      controller.confirmUpload(USER, JOB_ID, UPLOAD_ID, dto as never),
    ).resolves.toEqual({ id: ATTACHMENT_ID });
    expect(confirmUpload).toHaveBeenCalledWith(USER, JOB_ID, UPLOAD_ID, dto);
  });

  it('reportAttachment returns 201 for a new report', async () => {
    const report = jest.fn().mockResolvedValue({
      report: { id: 'report-uuid' },
      created: true,
    });
    const controller = build({ reports: { report } });
    const res = { status: jest.fn() };
    const dto = { reason: 'spam' };

    await expect(
      controller.reportAttachment(
        USER,
        JOB_ID,
        ATTACHMENT_ID,
        dto as never,
        res,
      ),
    ).resolves.toEqual({ id: 'report-uuid' });
    expect(report).toHaveBeenCalledWith(USER, JOB_ID, ATTACHMENT_ID, dto);
    expect(res.status).toHaveBeenCalledWith(HttpStatus.CREATED);
  });

  it('reportAttachment returns 200 when the caller already reported the photo', async () => {
    const report = jest.fn().mockResolvedValue({
      report: { id: 'report-uuid' },
      created: false,
    });
    const controller = build({ reports: { report } });
    const res = { status: jest.fn() };

    await expect(
      controller.reportAttachment(
        USER,
        JOB_ID,
        ATTACHMENT_ID,
        { reason: 'spam' },
        res,
      ),
    ).resolves.toEqual({ id: 'report-uuid' });
    expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
  });
});
