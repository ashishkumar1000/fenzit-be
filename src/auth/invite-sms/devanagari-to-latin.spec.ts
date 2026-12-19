import { transliterateDevanagari } from './devanagari-to-latin';

const NUKTA = '\u093C';

describe('transliterateDevanagari', () => {
  it('transliterates common names and drops the trailing inherent a', () => {
    expect(transliterateDevanagari('रवि')).toBe('ravi');
    expect(transliterateDevanagari('राम')).toBe('raam');
  });

  it('handles nukta consonants in both decomposed and precomposed input', () => {
    expect(transliterateDevanagari(`ज${NUKTA}`)).toBe('z');
    expect(transliterateDevanagari(`फ${NUKTA}`)).toBe('f');
    expect(transliterateDevanagari('ज़')).toBe('z');
    expect(transliterateDevanagari('फ़')).toBe('f');
  });

  it('emits the inherent a before an independent vowel', () => {
    // क carries its inherent "a" before the independent अ.
    expect(transliterateDevanagari('कअ')).toBe('kaa');
    expect(transliterateDevanagari('आ')).toBe('aa');
    expect(transliterateDevanagari('ऋ')).toBe('ri');
  });

  it('does not emit an inherent a when a vowel sign already closed the consonant', () => {
    expect(transliterateDevanagari('किअ')).toBe('kia');
  });

  it('maps anusvara and chandrabindu to n, and visarga to h', () => {
    expect(transliterateDevanagari('रं')).toBe('ran');
    expect(transliterateDevanagari('कँ')).toBe('kan');
    expect(transliterateDevanagari('कः')).toBe('kah');
    expect(transliterateDevanagari('किं')).toBe('kin');
  });

  it('maps visarga after a vowel sign or virama to h with no extra a', () => {
    expect(transliterateDevanagari('काः')).toBe('kaah');
    expect(transliterateDevanagari('किः')).toBe('kih');
    expect(transliterateDevanagari('क्ः')).toBe('kh');
  });

  it('drops the inherent a after a virama', () => {
    expect(transliterateDevanagari('क्')).toBe('k');
  });

  it('passes unknown characters through with the preceding inherent a', () => {
    expect(transliterateDevanagari('क1')).toBe('ka1');
    expect(transliterateDevanagari('Ravi 2')).toBe('Ravi 2');
  });
});
