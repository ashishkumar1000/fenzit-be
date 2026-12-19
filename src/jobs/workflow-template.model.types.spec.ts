import { parseTemplateSteps } from './workflow-template.model';

const validStep = {
  key: 'on_my_way',
  label: 'On My Way',
  requires_photo: false,
  requires_signature: false,
};

describe('parseTemplateSteps — strict shape validation', () => {
  it('defaults requires_location to true and optional fields to null', () => {
    expect(parseTemplateSteps([validStep])).toEqual([
      {
        ...validStep,
        requires_location: true,
        sets_status: null,
        advances_on: null,
      },
    ]);
  });

  it('refuses a non-boolean requires_location value', () => {
    expect(
      parseTemplateSteps([{ ...validStep, requires_location: 'yes' }]),
    ).toBeNull();
  });

  it('refuses non-boolean photo/signature flags', () => {
    expect(
      parseTemplateSteps([{ ...validStep, requires_photo: 1 }]),
    ).toBeNull();
    expect(
      parseTemplateSteps([{ ...validStep, requires_signature: 'no' }]),
    ).toBeNull();
  });

  it('refuses duplicate step keys and empty step lists', () => {
    expect(parseTemplateSteps([])).toBeNull();
    expect(parseTemplateSteps([validStep, { ...validStep }])).toBeNull();
  });

  it('refuses unknown sets_status and advances_on values', () => {
    expect(
      parseTemplateSteps([{ ...validStep, sets_status: 'cancelled' }]),
    ).toBeNull();
    expect(
      parseTemplateSteps([{ ...validStep, advances_on: 'signature' }]),
    ).toBeNull();
  });
});
