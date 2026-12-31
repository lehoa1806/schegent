// GENERATED FILE — do not edit.
//
// Emitted from src/lib/retry-condition.ts by scripts/generate-contract-schemas.mjs.
// Edit the source and run: npm run contracts:generate
//
// `npm run contracts:check` (the first target of verify:all) fails when this
// file and its source disagree, so a fix applied here alone cannot ship.

// Retry-Condition DSL — feature 010-pipeline-resilience.
//
// Hand-rolled lexer + recursive-descent parser + tree-walking evaluator for
// the operator-authored `retryCondition` expression on `PhaseDef`.
//
// Grammar (normative): specs/010-pipeline-resilience/contracts/retry-condition-grammar.ebnf
//
// Operator precedence (highest first):
//   1. 'not' / '!'   (unary, prefix-only, right-associative)
//   2. '>' '>=' '<' '<=' '==' '!='   (binary, non-associative — chains rejected)
//   3. 'and' / '&&'  (binary, left-associative)
//   4. 'or'  / '||'  (binary, left-associative)
//
// Reserved keywords are lowercase only and case-sensitive (FR-009). The `-`
// sign is part of a numeric literal token; unary `-` on identifiers or
// sub-expressions is rejected. The evaluator NEVER throws — runtime errors
// are returned as `{ ok: false; error }` (FR-013).

export type NumericLiteralExpr = { kind: 'number'; value: number };
export type IdentifierExpr = { kind: 'identifier'; name: string };
export type CompareOp = '>' | '>=' | '<' | '<=' | '==' | '!=';
export type CompareTerm = NumericLiteralExpr | IdentifierExpr;
export type CompareExpr = {
  kind: 'compare';
  op: CompareOp;
  left: CompareTerm;
  right: CompareTerm;
};
export type LogicalOp = 'and' | 'or';
export type LogicalExpr = {
  kind: 'logical';
  op: LogicalOp;
  left: Expression;
  right: Expression;
};
export type NotExpr = { kind: 'not'; expr: Expression };

export type Expression = CompareExpr | LogicalExpr | NotExpr;

export interface ValidationOk {
  readonly ok: true;
  readonly expression: Expression;
  readonly source: string;
}

export interface ValidationErr {
  readonly ok: false;
  readonly error: string;
}

export type ParseResult = ValidationOk | ValidationErr;

export interface EvaluationResult {
  readonly value: boolean;
  readonly missingKeys: ReadonlyArray<string>;
}

export interface EvaluationError {
  readonly error: string;
}

export type EvaluatorResult =
  | { readonly ok: true; readonly evaluation: EvaluationResult }
  | { readonly ok: false; readonly error: EvaluationError };

// ============================================================
// Lexer
// ============================================================

type TokenKind =
  | 'number'
  | 'identifier'
  | 'and'
  | 'or'
  | 'not'
  | 'lparen'
  | 'rparen'
  | 'op'
  | 'eof';

interface Token {
  kind: TokenKind;
  text: string;
  pos: number;
  value?: number; // for number tokens
  op?: CompareOp; // for op tokens
}

const IDENT_START = /[a-zA-Z_]/;
const IDENT_CONT = /[a-zA-Z0-9_]/;
const DIGIT = /[0-9]/;

class LexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LexError';
  }
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source.at(i);
    if (ch === undefined) break;
    // whitespace
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    // parens
    if (ch === '(') {
      tokens.push({ kind: 'lparen', text: '(', pos: i });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', text: ')', pos: i });
      i++;
      continue;
    }
    // logical && ||
    if (ch === '&' && source[i + 1] === '&') {
      tokens.push({ kind: 'and', text: '&&', pos: i });
      i += 2;
      continue;
    }
    if (ch === '|' && source[i + 1] === '|') {
      tokens.push({ kind: 'or', text: '||', pos: i });
      i += 2;
      continue;
    }
    // logical not !  (must check !=  first)
    if (ch === '!' && source[i + 1] !== '=') {
      tokens.push({ kind: 'not', text: '!', pos: i });
      i++;
      continue;
    }
    // compare operators
    if (ch === '>' || ch === '<' || ch === '=' || ch === '!') {
      const next = source[i + 1];
      let op: CompareOp | null = null;
      let len = 1;
      if (ch === '>' && next === '=') {
        op = '>=';
        len = 2;
      } else if (ch === '<' && next === '=') {
        op = '<=';
        len = 2;
      } else if (ch === '=' && next === '=') {
        op = '==';
        len = 2;
      } else if (ch === '!' && next === '=') {
        op = '!=';
        len = 2;
      } else if (ch === '>') {
        op = '>';
      } else if (ch === '<') {
        op = '<';
      }
      if (op === null) {
        throw new LexError(`unexpected '${ch}' at position ${i}`);
      }
      tokens.push({ kind: 'op', text: op, pos: i, op });
      i += len;
      continue;
    }
    // signed numeric literal — '-' is part of the number token
    if (ch === '-' && DIGIT.test(source[i + 1] ?? '')) {
      const start = i;
      i++;
      while (DIGIT.test(source[i] ?? '')) i++;
      if (source[i] === '.') {
        i++;
        if (!DIGIT.test(source[i] ?? '')) {
          throw new LexError(`malformed number at position ${start}`);
        }
        while (DIGIT.test(source[i] ?? '')) i++;
      }
      const text = source.slice(start, i);
      tokens.push({ kind: 'number', text, pos: start, value: Number(text) });
      continue;
    }
    if (ch === '-') {
      // Bare '-' that is not part of a literal token. Surface as an error so
      // unary-minus on identifiers or sub-expressions is rejected.
      throw new LexError(`unary minus is only permitted on numeric literals (position ${i})`);
    }
    // unsigned numeric literal
    if (DIGIT.test(ch)) {
      const start = i;
      while (DIGIT.test(source[i] ?? '')) i++;
      if (source[i] === '.') {
        i++;
        if (!DIGIT.test(source[i] ?? '')) {
          throw new LexError(`malformed number at position ${start}`);
        }
        while (DIGIT.test(source[i] ?? '')) i++;
      }
      const text = source.slice(start, i);
      tokens.push({ kind: 'number', text, pos: start, value: Number(text) });
      continue;
    }
    // identifier or keyword
    if (IDENT_START.test(ch)) {
      const start = i;
      while (IDENT_CONT.test(source[i] ?? '')) i++;
      const text = source.slice(start, i);
      if (text === 'and') tokens.push({ kind: 'and', text, pos: start });
      else if (text === 'or') tokens.push({ kind: 'or', text, pos: start });
      else if (text === 'not') tokens.push({ kind: 'not', text, pos: start });
      else tokens.push({ kind: 'identifier', text, pos: start });
      continue;
    }
    throw new LexError(`unexpected character '${ch}' at position ${i}`);
  }
  tokens.push({ kind: 'eof', text: '', pos: source.length });
  return tokens;
}

// ============================================================
// Parser (recursive descent)
// ============================================================

class ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ParseError';
  }
}

class Parser {
  private pos = 0;
  constructor(private readonly tokens: Token[]) {}

  private peek(): Token {
    return this.tokens.at(this.pos) ?? { kind: 'eof', text: '', pos: this.pos };
  }

  private next(): Token {
    const tok = this.tokens.at(this.pos);
    this.pos += 1;
    return tok ?? { kind: 'eof', text: '', pos: this.pos - 1 };
  }

  private expect(kind: TokenKind): Token {
    const tok = this.next();
    if (tok.kind !== kind) {
      throw new ParseError(`expected ${kind} at position ${tok.pos}, got ${tok.kind} '${tok.text}'`);
    }
    return tok;
  }

  parse(): Expression {
    const expr = this.parseOr();
    const trailing = this.peek();
    if (trailing.kind !== 'eof') {
      throw new ParseError(`unexpected token '${trailing.text}' at position ${trailing.pos}`);
    }
    return expr;
  }

  // OrExpr := AndExpr ( 'or' AndExpr )*
  private parseOr(): Expression {
    let left: Expression = this.parseAnd();
    while (this.peek().kind === 'or') {
      this.next();
      const right = this.parseAnd();
      left = { kind: 'logical', op: 'or', left, right };
    }
    return left;
  }

  // AndExpr := NotExpr ( 'and' NotExpr )*
  private parseAnd(): Expression {
    let left: Expression = this.parseNot();
    while (this.peek().kind === 'and') {
      this.next();
      const right = this.parseNot();
      left = { kind: 'logical', op: 'and', left, right };
    }
    return left;
  }

  // NotExpr := 'not' NotExpr | CompareExpr
  private parseNot(): Expression {
    if (this.peek().kind === 'not') {
      this.next();
      const expr = this.parseNot();
      return { kind: 'not', expr };
    }
    return this.parseCompare();
  }

  // CompareExpr := Primary CompareOp Primary | '(' Expression ')'
  private parseCompare(): Expression {
    if (this.peek().kind === 'lparen') {
      this.next();
      const inner = this.parseOr();
      this.expect('rparen');
      // Reject function-call shape: a '(' immediately following an identifier
      // would have been consumed at a higher level, so we don't need a check
      // here — the grammar has no production that allows it.
      return inner;
    }
    const left = this.parsePrimary();
    const opTok = this.peek();
    if (opTok.kind !== 'op' || opTok.op === undefined) {
      throw new ParseError(`expected comparison operator at position ${opTok.pos}, got '${opTok.text}'`);
    }
    this.next();
    const right = this.parsePrimary();
    // Reject chained comparison: 'a > b > c'.
    const after = this.peek();
    if (after.kind === 'op') {
      throw new ParseError(`chained comparisons are not permitted at position ${after.pos}`);
    }
    return { kind: 'compare', op: opTok.op, left, right };
  }

  // Primary := Number | Identifier
  private parsePrimary(): CompareTerm {
    const tok = this.peek();
    if (tok.kind === 'number') {
      this.next();
      return { kind: 'number', value: tok.value as number };
    }
    if (tok.kind === 'identifier') {
      this.next();
      // Reject member access ('.') and function call ('(') after identifier.
      // member access tokens never appear in our lexer (no '.'), and a '(' here
      // would be interpreted as a sub-expression — but that requires a
      // comparison operator after, which the loop above enforces.
      // Reject explicit '(' to disallow function-call shape.
      if (this.peek().kind === 'lparen') {
        throw new ParseError(`function-call syntax is not permitted at position ${this.peek().pos}`);
      }
      return { kind: 'identifier', name: tok.text };
    }
    throw new ParseError(`expected number or identifier at position ${tok.pos}, got '${tok.text}'`);
  }
}

/**
 * Parse a `retryCondition` source string into an expression tree.
 *
 * `maxLength`, when supplied, is refused before tokenization. A length is not a
 * parse: the check is one property read, on input the tokenizer would otherwise
 * walk character by character. Omitting the parameter preserves the behaviour this
 * function had before feature 111, exactly.
 *
 * The bound itself lives in `contracts/process-definitions.ts`
 * (`PHASE_RETRY_CONDITION_MAX_LEN`) and arrives here as an argument rather than an
 * import, because this module imports nothing: it is byte-mirrored into
 * `webview-ui/src/lib/` and `tests/lint/retry-condition-stays-inert.test.ts` pins
 * its importer list at exactly three.
 */
export function validate(source: string, maxLength?: number): ParseResult {
  if (typeof source !== 'string' || source.trim() === '') {
    return { ok: false, error: 'retryCondition source is empty' };
  }
  if (maxLength !== undefined && source.length > maxLength) {
    return {
      ok: false,
      error: `retryCondition is ${source.length} characters; the maximum is ${maxLength}`
    };
  }
  let tokens: Token[];
  try {
    tokens = tokenize(source);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  try {
    const expr = new Parser(tokens).parse();
    return { ok: true, expression: expr, source };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// ============================================================
// Evaluator
// ============================================================

export function evaluate(
  expression: Expression,
  metrics: Readonly<Record<string, number>>
): EvaluatorResult {
  try {
    const missingKeys = new Set<string>();
    const value = evalExpr(expression, metrics, missingKeys);
    if (typeof value !== 'boolean') {
      return { ok: false, error: { error: 'top-level expression did not produce a boolean' } };
    }
    return {
      ok: true,
      evaluation: { value, missingKeys: Object.freeze([...missingKeys]) }
    };
  } catch (e) {
    return { ok: false, error: { error: e instanceof Error ? e.message : String(e) } };
  }
}

function evalExpr(
  expr: Expression,
  metrics: Readonly<Record<string, number>>,
  missingKeys: Set<string>
): boolean {
  switch (expr.kind) {
    case 'compare': {
      const left = resolveTerm(expr.left, metrics, missingKeys);
      const right = resolveTerm(expr.right, metrics, missingKeys);
      switch (expr.op) {
        case '>':
          return left > right;
        case '>=':
          return left >= right;
        case '<':
          return left < right;
        case '<=':
          return left <= right;
        case '==':
          return left === right;
        case '!=':
          return left !== right;
      }
      throw new Error(`unreachable comparison operator: ${String((expr as { op: unknown }).op)}`);
    }
    case 'logical': {
      // Short-circuit semantics.
      const left = evalExpr(expr.left, metrics, missingKeys);
      if (expr.op === 'and') {
        if (!left) return false;
        return evalExpr(expr.right, metrics, missingKeys);
      }
      if (left) return true;
      return evalExpr(expr.right, metrics, missingKeys);
    }
    case 'not':
      return !evalExpr(expr.expr, metrics, missingKeys);
  }
}

function resolveTerm(
  term: CompareTerm,
  metrics: Readonly<Record<string, number>>,
  missingKeys: Set<string>
): number {
  if (term.kind === 'number') return term.value;
  if (Object.prototype.hasOwnProperty.call(metrics, term.name)) {
    const metricsMap: Readonly<Partial<Record<string, number>>> = metrics;
    const value = metricsMap[term.name];
    if (value !== undefined) return value;
  }
  missingKeys.add(term.name);
  return 0;
}

// ============================================================
// Judged-figure set (feature 194 — FR-007, FR-008)
// ============================================================

/**
 * The deduplicated identifier names a parsed `Expression` references.
 *
 * Walks the AST — never the source text — so the result cannot drift from
 * what `evaluate()` actually tested (FR-008). This is the judged-figure set:
 * feature 194's stagnation comparison is restricted to exactly these names,
 * so a metric the phase reports but the condition does not reference has no
 * effect on the comparison in either direction (FR-007).
 *
 * Kept beside the evaluator, in this sandboxed DSL module, rather than in the
 * controller that consumes it (AGENTS.md rule 15 — `retryCondition` reasoning
 * stays inside `lib/retry-condition`).
 */
export function referencedIdentifiers(expression: Expression): readonly string[] {
  const names = new Set<string>();
  collectIdentifiers(expression, names);
  return Object.freeze([...names]);
}

function collectIdentifiers(expr: Expression, names: Set<string>): void {
  switch (expr.kind) {
    case 'compare':
      collectTermIdentifier(expr.left, names);
      collectTermIdentifier(expr.right, names);
      return;
    case 'logical':
      collectIdentifiers(expr.left, names);
      collectIdentifiers(expr.right, names);
      return;
    case 'not':
      collectIdentifiers(expr.expr, names);
      return;
  }
  // Every arm above returns, so `expr` is `never` here and this assignment
  // compiles only while the switch covers the whole `Expression` union.
  // `evalExpr()` gets that guarantee for free from `noImplicitReturns` because
  // it returns `boolean`; this walker returns `void`, so a fourth variant would
  // fall past the switch, contribute no identifiers, and SHRINK the judged set —
  // a stagnation snapshot over fewer figures than the condition actually tested,
  // which overstates the count in the direction FR-009 forbids. No test could
  // catch it, because the variant that breaks it does not exist yet.
  //
  // Returned rather than thrown, unlike `evalExpr()`'s unreachable-operator
  // arm. `never` is assignable to `void`, so this consumes the binding without
  // changing behaviour at runtime: an object that is not an `Expression` at all
  // still contributes no identifiers instead of throwing out of `maybeEmit()`
  // in the middle of the run loop. The guard is the assignment, and it is a
  // compile-time one.
  const unhandled: never = expr;
  return unhandled;
}

function collectTermIdentifier(term: CompareTerm, names: Set<string>): void {
  if (term.kind === 'identifier') names.add(term.name);
}
