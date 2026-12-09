import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * The company-wide salary revision report (CAP-2, the Keka/Zoho
 * "salary revision report" idiom): one row per dated revision that starts in
 * a chosen month, with the pay it brings and the pay it replaces. Read-only;
 * the per-employee list stays on the structures endpoint.
 */

export class SalaryRevisionReportRow {
  @ApiProperty({ example: 'dbe80c26-5405-d06d-36d7-2d56fb048f2e' })
  userId: string;

  @ApiProperty({ example: 'Divya Bhat' })
  employeeName: string;

  @ApiPropertyOptional({ example: 'EMP-071', nullable: true })
  employeeCode: string | null;

  @ApiProperty({
    example: '2026-12-01',
    description: "The revision's effective date (the date it starts from).",
  })
  effectiveFrom: string;

  @ApiPropertyOptional({
    example: '11200.00',
    nullable: true,
    description:
      'The monthly gross this revision pays: the sum of its computed lines. Null when the stored lines no longer evaluate (a component turned off mid-formula), so the report never guesses a number.',
  })
  monthlyGross: string | null;

  @ApiPropertyOptional({
    example: '2026-09-01',
    nullable: true,
    description:
      'The effective date of the revision this one replaces, or null when it is the employee’s first salary.',
  })
  previousFrom: string | null;

  @ApiPropertyOptional({
    example: '10000.00',
    nullable: true,
    description:
      'That previous revision’s monthly gross, on the same terms as monthlyGross.',
  })
  previousGross: string | null;
}

export class SalaryRevisionReportView {
  @ApiProperty({ example: '2026-12' })
  month: string;

  @ApiProperty({ type: [SalaryRevisionReportRow] })
  rows: SalaryRevisionReportRow[];
}
