/**
 * One salary structure's lines, from wire text to exact money: the line
 * validation the save path applies, and the ONE calculator that turns a line
 * set into a monthly gross with a computed amount per line. Pure — no I/O.
 *
 * Three callers, so a figure can never disagree with another: the save path
 * (`salary-structures.service`) validates through here, the revision report's
 * `monthlyGross` and the editor's draft preview both read the same
 * `previewStructure`. Its arithmetic is the report's own — sum the unrounded
 * evaluated values, then round once — so the preview's gross and the saved
 * revision's gross are the same number to the paisa.
 */
import {
  evaluateStructure,
  moneyText,
  parseFormulaShape,
  MAX_STRUCTURE_LINES,
  type FormulaNode,
  type StructureLineInput,
} from './formula';
import { validationError } from './payroll.helpers';

/** One validated, storable line: amount (exact text) XOR formula AST. */
export interface StoredLine {
  componentId: string;
  amount?: string;
  formula?: FormulaNode;
}

/** The component-library fields this module needs (a small config table). */
export interface LibraryComponentRow {
  id: string;
  name: string;
  is_basic: boolean;
  active: boolean;
}

/** One line's contribution to the monthly gross, as display money text. */
export interface PreviewLine {
  componentId: string;
  componentName: string;
  computedAmount: string;
}

export interface StructurePreview {
  monthlyGross: string;
  lines: PreviewLine[];
}

export type StructurePreviewResult =
  { ok: true; preview: StructurePreview } | { ok: false; message: string };

export interface ValidatedStructureLines {
  stored: StoredLine[];
  /** Parsed inputs, ready to price — the shape `previewStructure` takes. */
  inputs: StructureLineInput[];
}

const UUID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Exact decimal money text: up to 12 integer digits, at most 2 decimals.
 *  12 digits keeps the Number() evaluation exact well inside 2^53, so a
 *  stored amount and its computed echo can never disagree by a paise. */
const AMOUNT_SHAPE = /^\d{1,12}(\.\d{1,2})?$/;

/**
 * The monthly gross a line set pays, plus each line's own computed amount.
 * A line that does not resolve is a failure, never ₹0.00: a draft missing an
 * amount or a base must be refused, not quietly under-reported.
 */
export function previewStructure(
  lines: StructureLineInput[],
): StructurePreviewResult {
  const evaluation = evaluateStructure(lines);
  if (!evaluation.ok) return { ok: false, message: evaluation.message };

  let total = 0;
  const previewLines: PreviewLine[] = [];
  for (const line of lines) {
    const value = evaluation.values.get(line.componentId);
    if (value === undefined) {
      return {
        ok: false,
        message: `"${line.name}" did not work out to an amount in this structure`,
      };
    }
    // Unrounded intermediates; the gross rounds once, below — the report's
    // contract, so summing the printed lines can differ by a paisa from it
    // and the printed gross is still the authoritative figure.
    total += value;
    previewLines.push({
      componentId: line.componentId,
      componentName: line.name,
      computedAmount: moneyText(value),
    });
  }
  return {
    ok: true,
    preview: { monthlyGross: moneyText(total), lines: previewLines },
  };
}

/**
 * The full line-validation pipeline. Throws 422 with a plain-English message
 * on the first problem; returns the normalised stored lines and their parsed
 * inputs otherwise. Runs against the payload only — the request is judged on
 * what it carries, never on stored state. Pricing (and its own refusals:
 * missing operand, cycle, zero-operand division, negative) is
 * `priceStructure`, a separate step so the save can name a missing basic
 * component before it reports a formula problem.
 */
export function validateStructureLines(
  rawLines: unknown[],
  library: LibraryComponentRow[],
): ValidatedStructureLines {
  if (!Array.isArray(rawLines) || rawLines.length === 0) {
    throw validationError(
      'A salary structure needs at least one component line',
    );
  }
  if (rawLines.length > MAX_STRUCTURE_LINES) {
    throw validationError(
      `A salary structure can have at most ${MAX_STRUCTURE_LINES} component lines`,
    );
  }

  const byId = new Map<string, LibraryComponentRow>(
    library.map((component) => [component.id, component]),
  );
  const seen = new Set<string>();
  const inputs: StructureLineInput[] = [];
  const stored: StoredLine[] = [];

  for (const raw of rawLines) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw validationError('Each line must be an object with a componentId');
    }
    const record = raw as Record<string, unknown>;
    const componentId = record['componentId'];
    if (
      typeof componentId !== 'string' ||
      UUID_SHAPE.test(componentId) === false
    ) {
      throw validationError(
        'Each line needs the componentId of a component in your library',
      );
    }
    const component = byId.get(componentId);
    if (!component) {
      throw validationError(
        'A line references a component that is not in your company library',
      );
    }
    if (seen.has(componentId)) {
      throw validationError(
        `"${component.name}" appears twice in this structure — one line per component`,
      );
    }
    if (!component.active) {
      throw validationError(
        `"${component.name}" is deactivated — reactivate it before using it in a structure`,
      );
    }
    seen.add(componentId);

    const keys = Object.keys(record);
    const hasAmount = keys.includes('amount');
    const hasFormula = keys.includes('formula');
    if (hasAmount === hasFormula) {
      throw validationError(
        `The "${component.name}" line needs exactly one of an amount or a formula`,
      );
    }

    if (hasAmount) {
      const amount = record['amount'];
      if (typeof amount !== 'string' || !AMOUNT_SHAPE.test(amount)) {
        throw validationError(
          `The "${component.name}" amount must be ₹0 or more, written as a plain number of at most 12 digits with at most two decimal places (like "20000.00")`,
        );
      }
      inputs.push({
        componentId,
        name: component.name,
        amount: Number(amount),
      });
      stored.push({ componentId, amount });
      continue;
    }

    const parsed = parseFormulaShape(record['formula']);
    if (!parsed.ok) {
      throw validationError(
        `The "${component.name}" formula is not valid: ${parsed.message}`,
      );
    }
    inputs.push({
      componentId,
      name: component.name,
      formula: parsed.formula,
    });
    stored.push({ componentId, formula: parsed.formula });
  }

  return { stored, inputs };
}

/** Prices a line set, refusing (422) rather than defaulting a missing value
 *  to ₹0.00 — the preview and the save both go through here. */
export function priceStructure(lines: StructureLineInput[]): StructurePreview {
  const result = previewStructure(lines);
  if (!result.ok) throw validationError(result.message);
  return result.preview;
}

/** The company's basic component must appear in every saved structure. Not
 *  part of line validation: a draft preview is useful before that line is
 *  added, and the save is where completeness is enforced. */
export function assertBasicComponent(
  library: LibraryComponentRow[],
  stored: StoredLine[],
): void {
  const basic = library.find((component) => component.is_basic);
  if (!basic) {
    throw validationError(
      'Your company has no basic component yet — mark one component as basic before saving a structure',
    );
  }
  if (!stored.some((line) => line.componentId === basic.id)) {
    throw validationError(
      `This structure does not pay "${basic.name}" — every structure must include the basic component`,
    );
  }
}
