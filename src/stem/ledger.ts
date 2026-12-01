const MAX_EXPR_LENGTH = 512;
const MAX_EXPR_TOKENS = 128;
const UNARY_FUNCTIONS = new Map<string, (value: number) => number>([
  ["abs", Math.abs], ["sqrt", Math.sqrt], ["cbrt", Math.cbrt], ["exp", Math.exp],
  ["ln", Math.log], ["log10", Math.log10], ["sin", Math.sin], ["cos", Math.cos], ["tan", Math.tan],
  ["asin", Math.asin], ["acos", Math.acos], ["atan", Math.atan],
  ["sinh", Math.sinh], ["cosh", Math.cosh], ["tanh", Math.tanh],
  ["asinh", Math.asinh], ["acosh", Math.acosh], ["atanh", Math.atanh],
]);
const PRECEDENCE = new Map([["+", 1], ["-", 1], ["*", 2], ["/", 2], ["^", 3], ["**", 3]]);

function finite(value: number): number {
  if (!Number.isFinite(value)) throw new Error("Expression requires finite real numbers at every step");
  return value === 0 ? 0 : value;
}

export function evaluateExpression(expression: string): number {
  if (typeof expression !== "string" || expression.length > MAX_EXPR_LENGTH) {
    throw new Error(`Expression must be a string of at most ${MAX_EXPR_LENGTH} characters`);
  }
  const tokens: string[] = [];
  const pattern = /\s+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[a-zA-Z][a-zA-Z0-9]*|\*\*|[+*/^()-]/y;
  while (pattern.lastIndex < expression.length) {
    const match = pattern.exec(expression);
    if (!match) throw new Error("Invalid character in expression");
    if (match[0].trim()) tokens.push(match[0]);
    if (tokens.length > MAX_EXPR_TOKENS) throw new Error(`Expression exceeds ${MAX_EXPR_TOKENS} tokens`);
  }
  let index = 0;
  function parenthesized(): number {
    if (tokens[index++] !== "(") throw new Error("Expected opening parenthesis");
    const result = parse(1);
    if (tokens[index++] !== ")") throw new Error("Expected closing parenthesis");
    return result;
  }
  function operand(): number {
    if (tokens[index] === "(") return parenthesized();
    const token = tokens[index++];
    if (token === "+") return parse(3);
    if (token === "-") return finite(-parse(3));
    if (token === "pi") return Math.PI;
    if (token === "e") return Math.E;
    if (token && /^[\d.]/.test(token)) return finite(Number(token));
    const fn = UNARY_FUNCTIONS.get(token);
    if (fn) return finite(fn(parenthesized()));
    throw new Error("Expected a number, constant, or supported function");
  }
  function parse(minPrec: number): number {
    let left = operand();
    while (index < tokens.length) {
      const op = tokens[index];
      const level = PRECEDENCE.get(op);
      if (level === undefined || level < minPrec) break;
      index++;
      const right = parse(level === 3 ? level : level + 1);
      switch (op) {
        case "+": left = finite(left + right); break;
        case "-": left = finite(left - right); break;
        case "*": left = finite(left * right); break;
        case "/": left = finite(left / right); break;
        default: left = finite(left ** right);
      }
    }
    return left;
  }
  const value = parse(1);
  if (index !== tokens.length) throw new Error("Unexpected trailing input");
  return value;
}

export interface LedgerEntry {
  id: string;
  expression: string;
  unit: string;
  value: number;
  displayUnit: string;
  decimals: number;
  displayValue: number;
  text: string;
  reused: boolean;
}
export interface LedgerIssue {
  resultId: string;
  code: string;
  expected: unknown;
  actual: unknown;
}
export class LedgerValidationError extends Error {
  constructor(public readonly issues: LedgerIssue[]) {
    super(issues.map(issue => `${issue.resultId}: ${issue.code}`).join("; "));
    this.name = "LedgerValidationError";
  }
}
export const ledgerPlanSchema = {
  type: "object", additionalProperties: false, required: ["entries"],
  properties: { assumptions: { type: "array", maxItems: 16, items: { type: "string", minLength: 1, maxLength: 500 } }, entries: { type: "array", minItems: 1, maxItems: 32, items: {
    type: "object", additionalProperties: false, required: ["id", "expression", "unit"],
    properties: {
      id: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9_]{0,63}$" },
      expression: { type: "string", minLength: 1, maxLength: 512 },
      unit: { type: "string", minLength: 1, maxLength: 64 },
      displayUnit: { type: "string", minLength: 1, maxLength: 64 },
      decimals: { type: "integer", minimum: 0, maximum: 10 },
    },
  } } },
} as const;

type Input = Pick<LedgerEntry, "id" | "expression" | "unit" | "displayUnit" | "decimals">;
type Dimensions = readonly number[];
interface Unit { scale: number; dimensions: Dimensions }
const dimensions = (m = 0, kg = 0, s = 0, a = 0, k = 0, mol = 0, cd = 0, angle = 0): Dimensions => [m, kg, s, a, k, mol, cd, angle];
const units = new Map<string, Unit>([
  ["1", { scale: 1, dimensions: dimensions() }], ["%", { scale: 0.01, dimensions: dimensions() }],
  ["m", { scale: 1, dimensions: dimensions(1) }], ["g", { scale: 0.001, dimensions: dimensions(0, 1) }],
  ["kg", { scale: 1, dimensions: dimensions(0, 1) }], ["s", { scale: 1, dimensions: dimensions(0, 0, 1) }],
  ["A", { scale: 1, dimensions: dimensions(0, 0, 0, 1) }], ["K", { scale: 1, dimensions: dimensions(0, 0, 0, 0, 1) }],
  ["mol", { scale: 1, dimensions: dimensions(0, 0, 0, 0, 0, 1) }], ["cd", { scale: 1, dimensions: dimensions(0, 0, 0, 0, 0, 0, 1) }],
  ["rad", { scale: 1, dimensions: dimensions(0, 0, 0, 0, 0, 0, 0, 1) }],
  ["deg", { scale: Math.PI / 180, dimensions: dimensions(0, 0, 0, 0, 0, 0, 0, 1) }],
  ["°", { scale: Math.PI / 180, dimensions: dimensions(0, 0, 0, 0, 0, 0, 0, 1) }],
  ["Hz", { scale: 1, dimensions: dimensions(0, 0, -1) }],
  ["N", { scale: 1, dimensions: dimensions(1, 1, -2) }],
  ["Pa", { scale: 1, dimensions: dimensions(-1, 1, -2) }],
  ["J", { scale: 1, dimensions: dimensions(2, 1, -2) }],
  ["W", { scale: 1, dimensions: dimensions(2, 1, -3) }],
  ["C", { scale: 1, dimensions: dimensions(0, 0, 1, 1) }],
  ["V", { scale: 1, dimensions: dimensions(2, 1, -3, -1) }],
  ["ohm", { scale: 1, dimensions: dimensions(2, 1, -3, -2) }],
]);
const prefixes = new Map<string, number>([["da", 1e1], ["Y", 1e24], ["Z", 1e21], ["E", 1e18], ["P", 1e15], ["T", 1e12], ["G", 1e9], ["M", 1e6], ["k", 1e3], ["h", 1e2], ["d", 1e-1], ["c", 1e-2], ["m", 1e-3], ["u", 1e-6], ["µ", 1e-6], ["μ", 1e-6], ["n", 1e-9], ["p", 1e-12], ["f", 1e-15], ["a", 1e-18], ["z", 1e-21], ["y", 1e-24]]);
function fail(resultId: string, code: string, expected: unknown, actual: unknown): never {
  throw new LedgerValidationError([{ resultId, code, expected, actual }]);
}
function atom(symbol: string, id: string): Unit {
  const direct = units.get(symbol);
  if (direct) return direct;
  for (const [prefix, scale] of prefixes) {
    const base = symbol.startsWith(prefix) ? symbol.slice(prefix.length) : "";
    const found = units.get(base);
    if (found && !["kg", "1", "%", "deg", "°"].includes(base)) return { scale: found.scale * scale, dimensions: found.dimensions };
  }
  return fail(id, "unsupported_unit", "SI units, prefixes, %, rad, deg and compounds", symbol);
}
/** Multiplication/division and integer powers only; temperatures with offsets are unsupported. */
function parseUnit(source: string, id: string): Unit {
  if (/\s/u.test(source)) return fail(id, "invalid_unit", "unit without internal whitespace; use explicit * for products", source);
  const text = source.replace(/·/g, "*").replace(/²/g, "^2").replace(/³/g, "^3");
  const pattern = /(1|%|°|[A-Za-zµμ]+)(?:\^(-?\d+))?/y;
  let index = 0;
  let direction = 1;
  let scale = 1;
  const dims = Array<number>(8).fill(0);
  while (index < text.length) {
    pattern.lastIndex = index;
    const match = pattern.exec(text);
    if (!match) return fail(id, "invalid_unit", "unit products such as kg*m/s^2", source);
    const power = Number(match[2] ?? 1) * direction;
    if (Math.abs(power) > 12) return fail(id, "invalid_unit_power", "integer power from -12 to 12", power);
    const unit = atom(match[1], id);
    scale *= unit.scale ** power;
    unit.dimensions.forEach((value, i) => { dims[i] += value * power; });
    index = pattern.lastIndex;
    if (index === text.length) break;
    const operator = text[index++];
    if (operator !== "*" && operator !== "/" || index === text.length) return fail(id, "invalid_unit", "unit products such as kg*m/s^2", source);
    direction = operator === "/" ? -1 : 1;
  }
  if (!text || !Number.isFinite(scale) || scale <= 0) return fail(id, "invalid_unit", "finite positive unit scale", source);
  return { scale, dimensions: dims };
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function validate(plan: unknown): Input[] {
  if (!record(plan) || Object.keys(plan).some(key => !["entries", "assumptions"].includes(key)) || !Array.isArray(plan.entries) || plan.entries.length < 1 || plan.entries.length > 32) {
    return fail("$plan", "invalid_plan", "object with 1 to 32 entries and optional assumptions", plan);
  }
  if (Object.hasOwn(plan, "assumptions") && (!Array.isArray(plan.assumptions) || plan.assumptions.length > 16 || !plan.assumptions.every(value => typeof value === "string" && value.trim().length > 0 && value.length <= 500 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)))) {
    return fail("$plan", "invalid_assumptions", "up to 16 nonempty strings of at most 500 characters without controls", plan.assumptions);
  }
  const ids = new Set<string>();
  return plan.entries.map((entry: unknown, index: number) => {
    const id = record(entry) && typeof entry.id === "string" ? entry.id : `$entries[${index}]`;
    if (!record(entry) || Object.keys(entry).some(key => !["id", "expression", "unit", "displayUnit", "decimals"].includes(key))) return fail(id, "invalid_entry", "id, expression, unit and optional displayUnit/decimals", entry);
    if (typeof entry.id !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(entry.id)) return fail(id, "invalid_id", "ASCII letter followed by up to 63 letters, digits or underscores", entry.id);
    if (ids.has(id)) return fail(id, "duplicate_id", "unique result ID", id);
    ids.add(id);
    for (const key of ["expression", "unit", "displayUnit"] as const) {
      if (key === "displayUnit" && entry[key] === undefined && !Object.hasOwn(entry, key)) continue;
      const value = entry[key];
      if (typeof value !== "string" || !value.trim() || value.length > (key === "expression" ? 512 : 64) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return fail(id, "invalid_field", `${key}: nonempty bounded string without control characters`, value);
    }
    const decimals = Object.hasOwn(entry, "decimals") ? entry.decimals : 6;
    if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 10) return fail(id, "invalid_decimals", "integer from 0 to 10", decimals);
    return { id, expression: (entry.expression as string).trim(), unit: (entry.unit as string).trim(), displayUnit: ((entry.displayUnit ?? entry.unit) as string).trim(), decimals };
  });
}
// Conservative echo guard: it rejects literal echoes and simple identity arithmetic,
// while retaining legitimate computations such as sin(0), abs(-5), 1-1 and 2*0.
function obviousNoop(expression: string): boolean {
  let reduced = expression.replace(/\s+/g, "").replace(/[()]/g, "");
  const atomic = /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|@[A-Za-z][A-Za-z0-9_]*|pi|e)$/;
  if (atomic.test(reduced)) return true;
  let prior: string;
  do {
    prior = reduced;
    reduced = reduced.replace(/(?:\*\*|[*/^])\+?1(?:\.0+)?(?![\d.eE])/g, "")
      .replace(/[+-]0(?:\.0+)?(?![\d.eE])/g, "")
      .replace(/^\+?0(?:\.0+)?\+/, "")
      .replace(/^\+?1(?:\.0+)?\*/, "");
  } while (reduced !== prior);
  return /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|@[A-Za-z][A-Za-z0-9_]*|pi|e)$/.test(reduced);
}

/** @id inserts the verified raw value in that entry's declared unit, never rounded display text.
 * Results retain input order; dependencies may refer forward. Errors never return a partial ledger.
 */
export function executeLedger(plan: unknown, previous: readonly LedgerEntry[] = []): LedgerEntry[] {
  const inputs = validate(plan);
  const byId = new Map(inputs.map(input => [input.id, input]));
  const completed = new Map<string, LedgerEntry>();
  const active = new Set<string>();
  const old = new Map(previous.map(entry => [entry.id, entry]));
  function execute(input: Input): LedgerEntry {
    const done = completed.get(input.id);
    if (done) return done;
    if (active.has(input.id)) return fail(input.id, "cyclic_reference", "acyclic result dependencies", input.id);
    active.add(input.id);
    let depChanged = false;
    const expression = input.expression.replace(/@([A-Za-z][A-Za-z0-9_]*)/g, (_match, id: string) => {
      const dependency = byId.get(id);
      if (!dependency) return fail(input.id, "unknown_reference", "existing result ID", id);
      const result = execute(dependency);
      if (!result.reused) depChanged = true;
      return `(${result.value})`;
    });
    const source = parseUnit(input.unit, input.id);
    const display = parseUnit(input.displayUnit, input.id);
    if (source.dimensions.some((value, i) => value !== display.dimensions[i])) return fail(input.id, "incompatible_units", input.unit, input.displayUnit);
    const prior = old.get(input.id);
    const reusable = Boolean(
      !depChanged &&
      prior &&
      prior.expression === input.expression &&
      prior.unit === input.unit &&
      prior.displayUnit === input.displayUnit &&
      prior.decimals === input.decimals &&
      Number.isFinite(prior.value),
    );
    let value: number;
    try { value = reusable ? prior!.value : evaluateExpression(expression); }
    catch (error) { return fail(input.id, "invalid_expression", "finite expression with valid @references", error instanceof Error ? error.message : String(error)); }
    if (source.scale === display.scale && obviousNoop(input.expression)) return fail(input.id, "noop_expression", "a calculation or nonidentity unit conversion", input.expression);
    const converted = value * (source.scale / display.scale);
    if (!Number.isFinite(converted)) return fail(input.id, "nonfinite_conversion", "finite converted value", converted);
    let rendered = converted.toFixed(input.decimals);
    const displayValue = Number(rendered) === 0 ? 0 : Number(rendered);
    if (displayValue === 0) rendered = (0).toFixed(input.decimals);
    const result: LedgerEntry = { ...input, value, displayValue, text: `${rendered}${input.displayUnit === "1" ? "" : ` ${input.displayUnit}`}`, reused: reusable };
    completed.set(input.id, result);
    active.delete(input.id);
    return result;
  }
  return inputs.map(execute);
}
