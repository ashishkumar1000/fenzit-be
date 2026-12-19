import { validateStructureLines } from './structure-lines';

/**
 * Structure line validation envelope boundaries: a non-object line and a
 * malformed/missing componentId are refused with their plain-English 422
 * before any component library lookup can succeed.
 */
const BASIC_ID = '11111111-1111-4111-8111-111111111111';
const library = [{ id: BASIC_ID, name: 'Basic', is_basic: true, active: true }];

describe('validateStructureLines — malformed line envelopes', () => {
  it.each([null, 'Basic', 42, [], true])(
    'refuses a non-object line %p with a 422 naming the line rule',
    (line) => {
      expect(() => validateStructureLines([line], library)).toThrow(
        'Each line must be an object with a componentId',
      );
    },
  );

  it.each([undefined, null, 42, 'not-a-uuid', '1234'])(
    'refuses a bad componentId %p with a 422 naming the tool rule',
    (componentId) => {
      expect(() =>
        validateStructureLines([{ componentId, amount: '100.00' }], library),
      ).toThrow(
        'Each line needs the componentId of a component in your library',
      );
    },
  );

  it('accepts a well-formed line for a known active component', () => {
    const out = validateStructureLines(
      [{ componentId: BASIC_ID, amount: '100.00' }],
      library,
    );
    expect(out.stored).toEqual([{ componentId: BASIC_ID, amount: '100.00' }]);
    expect(out.inputs[0]).toMatchObject({
      componentId: BASIC_ID,
      name: 'Basic',
      amount: 100,
    });
  });
});
