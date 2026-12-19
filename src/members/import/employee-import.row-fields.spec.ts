import type { ImportSnapshot, PhoneState } from './employee-import.snapshot';
import {
  blankToNull,
  col,
  mobileStatus,
  resolveSkills,
  type FieldReport,
} from './employee-import.row-fields';

const phoneState = (over: Partial<PhoneState> = {}): PhoneState => ({
  inThisCompany: null,
  liveElsewhere: false,
  blocked: null,
  ...over,
});

const snapshot = (over: Partial<ImportSnapshot> = {}): ImportSnapshot => ({
  offices: [],
  skills: [],
  employeeCodes: new Map(),
  phones: new Map(),
  membersById: new Map(),
  memberIdByPhone: new Map(),
  memberIdByCode: new Map(),
  ...over,
});

function reporter() {
  const calls: [string, string][] = [];
  const report: FieldReport = (key, message) => calls.push([key, message]);
  return { calls, report };
}

describe('employee import row fields', () => {
  it('col returns the header without the required star, or the key when unknown', () => {
    expect(col('mobile')).toBe('Mobile number');
    expect(col('notAColumn' as never)).toBe('notAColumn');
  });

  it('blankToNull trims and treats whitespace-only as missing', () => {
    expect(blankToNull(undefined)).toBeNull();
    expect(blankToNull('   ')).toBeNull();
    expect(blankToNull('\u00a0')).toBeNull();
    expect(blankToNull('  Asha ')).toBe('Asha');
  });

  describe('mobileStatus', () => {
    it('reports nothing for a phone not in the snapshot', () => {
      const { calls, report } = reporter();
      mobileStatus('9111111111', snapshot(), report);
      expect(calls).toEqual([]);
    });

    it.each(['staff', 'disabled'] as const)(
      'refuses a blocked (%s) phone',
      (blocked) => {
        const { calls, report } = reporter();
        mobileStatus(
          '9111111111',
          snapshot({
            phones: new Map([['9111111111', phoneState({ blocked })]]),
          }),
          report,
        );
        expect(calls).toEqual([
          ['mobile', 'This mobile number cannot be used.'],
        ]);
      },
    );

    it.each(['active', 'invited'] as const)(
      'refuses a phone already in this company (%s)',
      (status) => {
        const { calls, report } = reporter();
        mobileStatus(
          '9111111111',
          snapshot({
            phones: new Map([
              [
                '9111111111',
                phoneState({
                  inThisCompany: { status, role: 'employee', userId: 'u1' },
                }),
              ],
            ]),
          }),
          report,
        );
        expect(calls).toEqual([
          [
            'mobile',
            'This mobile number is already used by someone in your company.',
          ],
        ]);
      },
    );

    it('allows a removed member here to be re-activated', () => {
      const { calls, report } = reporter();
      mobileStatus(
        '9111111111',
        snapshot({
          phones: new Map([
            [
              '9111111111',
              phoneState({
                inThisCompany: {
                  status: 'removed',
                  role: 'employee',
                  userId: 'u1',
                },
              }),
            ],
          ]),
        }),
        report,
      );
      expect(calls).toEqual([]);
    });

    it('refuses a removed member here who is now live in another company', () => {
      const { calls, report } = reporter();
      mobileStatus(
        '9111111111',
        snapshot({
          phones: new Map([
            [
              '9111111111',
              phoneState({
                inThisCompany: {
                  status: 'removed',
                  role: 'employee',
                  userId: 'u1',
                },
                liveElsewhere: true,
              }),
            ],
          ]),
        }),
        report,
      );
      expect(calls).toEqual([
        [
          'mobile',
          'This mobile number is already registered with another company.',
        ],
      ]);
    });

    it('refuses a phone registered live with another company', () => {
      const { calls, report } = reporter();
      mobileStatus(
        '9111111111',
        snapshot({
          phones: new Map([
            ['9111111111', phoneState({ liveElsewhere: true })],
          ]),
        }),
        report,
      );
      expect(calls).toEqual([
        [
          'mobile',
          'This mobile number is already registered with another company.',
        ],
      ]);
    });
  });

  describe('resolveSkills', () => {
    const skills = [
      { id: 's1', name: 'AC Service' },
      { id: 's2', name: 'Electrician' },
    ];

    it('returns no skills for a blank cell', () => {
      const { calls, report } = reporter();
      expect(resolveSkills('', snapshot({ skills }), report)).toEqual([]);
      expect(calls).toEqual([]);
    });

    it('matches names case-insensitively and removes duplicate ids', () => {
      const { calls, report } = reporter();
      expect(
        resolveSkills(
          ' ac service,AC SERVICE, Electrician ',
          snapshot({ skills }),
          report,
        ),
      ).toEqual(['s1', 's2']);
      expect(calls).toEqual([]);
    });

    it('filters empty segments from trailing or repeated commas', () => {
      for (const raw of ['AC Service, ,', 'AC Service,, ,', ' ,AC Service,,']) {
        const { calls, report } = reporter();
        expect(resolveSkills(raw, snapshot({ skills }), report)).toEqual([
          's1',
        ]);
        expect(calls).toEqual([]);
      }
    });

    it('accepts exactly 20 skills and rejects the 21st', () => {
      const twenty = Array.from({ length: 20 }, (_, i) => ({
        id: `id-${i + 1}`,
        name: `Skill ${i + 1}`,
      }));
      const names = twenty.map((s) => s.name);
      const ok = reporter();
      expect(
        resolveSkills(names.join(','), snapshot({ skills: twenty }), ok.report),
      ).toEqual(twenty.map((s) => s.id));
      expect(ok.calls).toEqual([]);

      const tooMany = reporter();
      expect(
        resolveSkills(
          [...names, 'Skill 21'].join(','),
          snapshot({ skills: twenty }),
          tooMany.report,
        ),
      ).toEqual([]);
      expect(tooMany.calls).toEqual([
        ['skills', 'You can add a maximum of 20 skills for one employee.'],
      ]);
    });

    it('refuses more than 20 skills', () => {
      const { calls, report } = reporter();
      const many = Array.from({ length: 21 }, (_, i) => `Skill ${i}`).join(
        ', ',
      );
      expect(resolveSkills(many, snapshot({ skills }), report)).toEqual([]);
      expect(calls).toEqual([
        ['skills', 'You can add a maximum of 20 skills for one employee.'],
      ]);
    });

    it('suggests a close skill and otherwise says it is not valid', () => {
      const { calls, report } = reporter();
      resolveSkills('AC Servce,Plumber', snapshot({ skills }), report);
      expect(calls).toEqual([
        [
          'skills',
          '"AC Servce" is not in the skills list. Did you mean "AC Service"?',
        ],
        [
          'skills',
          '"Plumber" is not a valid skill. Please check the skills list.',
        ],
      ]);
    });
  });
});
