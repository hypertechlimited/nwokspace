/**
 * @file sheetFormula.ts
 * @description Safe, deterministic, zero-eval recursive-descent spreadsheet formula engine
 * and RFC-4180 CSV serializer/parser for Afno Sheets.
 */

export type CellScalar = number | string | boolean;

export function colIndexToLetters(col: number): string {
  let n = col;
  let out = '';
  while (n >= 0) {
    out = String.fromCharCode((n % 26) + 65) + out;
    n = Math.floor(n / 26) - 1;
  }
  return out;
}

export function lettersToColIndex(letters: string): number {
  const clean = letters.toUpperCase();
  let col = 0;
  for (let i = 0; i < clean.length; i++) {
    const code = clean.charCodeAt(i);
    if (code < 65 || code > 90) return -1;
    col = col * 26 + (code - 64);
  }
  return col - 1;
}

export function parseCellRef(ref: string): { col: number; row: number } | null {
  const match = /^\$?([A-Z]{1,3})\$?(\d{1,4})$/i.exec(ref.trim());
  if (!match) return null;
  const col = lettersToColIndex(match[1]);
  const row = Number(match[2]) - 1;
  if (col < 0 || row < 0) return null;
  return { col, row };
}

export function formatCellRef(col: number, row: number): string {
  return `${colIndexToLetters(col)}${row + 1}`;
}

export function expandCellRange(startRef: string, endRef: string): string[] {
  const a = parseCellRef(startRef);
  const b = parseCellRef(endRef);
  if (!a || !b) return [];
  const minCol = Math.min(a.col, b.col);
  const maxCol = Math.max(a.col, b.col);
  const minRow = Math.min(a.row, b.row);
  const maxRow = Math.max(a.row, b.row);
  if ((maxCol - minCol + 1) * (maxRow - minRow + 1) > 4000) {
    return [];
  }
  const refs: string[] = [];
  for (let r = minRow; r <= maxRow; r++) {
    for (let c = minCol; c <= maxCol; c++) {
      refs.push(formatCellRef(c, r));
    }
  }
  return refs;
}

type TokenKind =
  | 'number'
  | 'string'
  | 'ident'
  | 'op'
  | 'lparen'
  | 'rparen'
  | 'comma'
  | 'colon'
  | 'eof';

interface Token {
  kind: TokenKind;
  value: string;
}

function tokenizeFormula(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen', value: '(' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', value: ')' });
      i += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma', value: ',' });
      i += 1;
      continue;
    }
    if (ch === ':') {
      tokens.push({ kind: 'colon', value: ':' });
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let str = '';
      i += 1;
      while (i < expr.length && expr[i] !== quote) {
        if (expr[i] === '\\' && i + 1 < expr.length) {
          str += expr[i + 1];
          i += 2;
        } else {
          str += expr[i];
          i += 1;
        }
      }
      if (i < expr.length) i += 1;
      tokens.push({ kind: 'string', value: str });
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (two === '<=' || two === '>=' || two === '!=' || two === '<>' || two === '==') {
      tokens.push({ kind: 'op', value: two === '<>' ? '!=' : two === '==' ? '=' : two });
      i += 2;
      continue;
    }
    if ('+-*/%=<>'.includes(ch)) {
      tokens.push({ kind: 'op', value: ch });
      i += 1;
      continue;
    }
    if (/\d/.test(ch) || (ch === '.' && /\d/.test(expr[i + 1] ?? ''))) {
      let num = '';
      while (i < expr.length && /[\d.]/.test(expr[i])) {
        num += expr[i];
        i += 1;
      }
      tokens.push({ kind: 'number', value: num });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let ident = '';
      while (i < expr.length && /[A-Za-z0-9_.$]/.test(expr[i])) {
        ident += expr[i];
        i += 1;
      }
      tokens.push({ kind: 'ident', value: ident });
      continue;
    }
    throw new Error('#ERR!');
  }
  tokens.push({ kind: 'eof', value: '' });
  return tokens;
}

function toNumeric(val: CellScalar): number {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (typeof val === 'boolean') return val ? 1 : 0;
  const trimmed = val.trim();
  if (!trimmed) return 0;
  const n = Number(trimmed);
  if (Number.isNaN(n)) {
    throw new Error('#VALUE!');
  }
  return n;
}

function isErrorText(v: unknown): v is string {
  return typeof v === 'string' && v.startsWith('#') && v.endsWith('!');
}

export function evaluateSheetCell(
  ref: string,
  cells: Record<string, string>,
  visited: Set<string> = new Set(),
  memo: Map<string, CellScalar> = new Map()
): CellScalar {
  const normalized = ref.trim().toUpperCase().replace(/\$/g, '');
  if (memo.has(normalized)) return memo.get(normalized)!;
  if (visited.has(normalized)) return '#CYCLE!';

  const raw = cells[normalized] ?? '';
  if (!raw.startsWith('=')) {
    if (raw === '') return '';
    const num = Number(raw);
    const val: CellScalar = raw.trim() !== '' && !Number.isNaN(num) ? num : raw;
    memo.set(normalized, val);
    return val;
  }

  visited.add(normalized);
  try {
    const tokens = tokenizeFormula(raw.slice(1));
    let pos = 0;

    const peek = (): Token => tokens[pos] ?? { kind: 'eof', value: '' };
    const consume = (): Token => {
      const cur = peek();
      pos += 1;
      return cur;
    };

    const resolveSingleCell = (cellRef: string): CellScalar => {
      const res = evaluateSheetCell(cellRef, cells, visited, memo);
      if (isErrorText(res)) throw new Error(res);
      return res;
    };

    const collectArgValues = (): CellScalar[] => {
      if (peek().kind === 'ident' && tokens[pos + 1]?.kind === 'colon') {
        const startIdent = consume().value;
        consume(); // :
        const endTok = consume();
        if (endTok.kind !== 'ident') throw new Error('#REF!');
        const refs = expandCellRange(startIdent, endTok.value);
        if (refs.length === 0) throw new Error('#REF!');
        return refs.map((r) => resolveSingleCell(r));
      }
      return [parseComparison()];
    };

    const parseFunctionCall = (fnName: string): CellScalar => {
      consume(); // (
      const rawArgs: CellScalar[][] = [];
      if (peek().kind !== 'rparen') {
        rawArgs.push(collectArgValues());
        while (peek().kind === 'comma') {
          consume();
          rawArgs.push(collectArgValues());
        }
      }
      if (consume().kind !== 'rparen') throw new Error('#ERR!');
      const flat = rawArgs.flat();
      const nums = (): number[] =>
        flat
          .filter((v) => v !== '')
          .map((v) => (typeof v === 'number' ? v : Number(v)))
          .filter((n) => Number.isFinite(n));

      switch (fnName.toUpperCase()) {
        case 'SUM':
          return nums().reduce((acc, n) => acc + n, 0);
        case 'AVERAGE':
        case 'AVG': {
          const list = nums();
          return list.length === 0 ? 0 : list.reduce((a, b) => a + b, 0) / list.length;
        }
        case 'COUNT':
          return nums().length;
        case 'MIN': {
          const list = nums();
          return list.length === 0 ? 0 : Math.min(...list);
        }
        case 'MAX': {
          const list = nums();
          return list.length === 0 ? 0 : Math.max(...list);
        }
        case 'ABS': {
          if (flat.length === 0) throw new Error('#ERR!');
          return Math.abs(toNumeric(flat[0]));
        }
        case 'ROUND': {
          if (flat.length === 0) throw new Error('#ERR!');
          const n = toNumeric(flat[0]);
          const digits = flat.length > 1 ? Math.max(0, Math.min(8, Math.trunc(toNumeric(flat[1])))) : 0;
          const factor = 10 ** digits;
          return Math.round(n * factor) / factor;
        }
        case 'IF': {
          const cond = rawArgs[0]?.[0];
          const truthy =
            typeof cond === 'boolean'
              ? cond
              : typeof cond === 'number'
                ? cond !== 0
                : String(cond ?? '').trim().toLowerCase() === 'true';
          return truthy ? (rawArgs[1]?.[0] ?? '') : (rawArgs[2]?.[0] ?? '');
        }
        default:
          throw new Error('#NAME?');
      }
    };

    const parsePrimary = (): CellScalar => {
      const tok = peek();
      if (tok.kind === 'number') {
        consume();
        return Number(tok.value);
      }
      if (tok.kind === 'string') {
        consume();
        return tok.value;
      }
      if (tok.kind === 'lparen') {
        consume();
        const inner = parseComparison();
        if (consume().kind !== 'rparen') throw new Error('#ERR!');
        return inner;
      }
      if (tok.kind === 'ident') {
        consume();
        if (peek().kind === 'lparen') {
          return parseFunctionCall(tok.value);
        }
        const upper = tok.value.toUpperCase();
        if (upper === 'TRUE') return true;
        if (upper === 'FALSE') return false;
        if (!parseCellRef(upper)) throw new Error('#REF!');
        return resolveSingleCell(upper);
      }
      throw new Error('#ERR!');
    };

    const parseUnary = (): CellScalar => {
      if (peek().kind === 'op' && (peek().value === '+' || peek().value === '-')) {
        const op = consume().value;
        const val = toNumeric(parseUnary());
        return op === '-' ? -val : val;
      }
      return parsePrimary();
    };

    const parseMulDiv = (): CellScalar => {
      let left = parseUnary();
      while (peek().kind === 'op' && (peek().value === '*' || peek().value === '/' || peek().value === '%')) {
        const op = consume().value;
        const right = toNumeric(parseUnary());
        const lNum = toNumeric(left);
        if (op === '*') left = lNum * right;
        else if (op === '/') {
          if (right === 0) throw new Error('#DIV/0!');
          left = lNum / right;
        } else {
          if (right === 0) throw new Error('#DIV/0!');
          left = lNum % right;
        }
      }
      return left;
    };

    const parseAddSub = (): CellScalar => {
      let left = parseMulDiv();
      while (peek().kind === 'op' && (peek().value === '+' || peek().value === '-')) {
        const op = consume().value;
        const right = parseMulDiv();
        if (op === '+') {
          left = toNumeric(left) + toNumeric(right);
        } else {
          left = toNumeric(left) - toNumeric(right);
        }
      }
      return left;
    };

    const parseComparison = (): CellScalar => {
      let left = parseAddSub();
      while (
        peek().kind === 'op' &&
        ['=', '!=', '<', '<=', '>', '>='].includes(peek().value)
      ) {
        const op = consume().value;
        const right = parseAddSub();
        if (op === '=') left = left === right;
        else if (op === '!=') left = left !== right;
        else {
          const lNum = toNumeric(left);
          const rNum = toNumeric(right);
          if (op === '<') left = lNum < rNum;
          else if (op === '<=') left = lNum <= rNum;
          else if (op === '>') left = lNum > rNum;
          else left = lNum >= rNum;
        }
      }
      return left;
    };

    const result = parseComparison();
    if (peek().kind !== 'eof') {
      throw new Error('#ERR!');
    }
    memo.set(normalized, result);
    return result;
  } catch (err) {
    const code = err instanceof Error && isErrorText(err.message) ? err.message : '#ERR!';
    memo.set(normalized, code);
    return code;
  } finally {
    visited.delete(normalized);
  }
}

export function formatSheetValue(val: CellScalar): string {
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return '#ERR!';
    return Number.isInteger(val) ? String(val) : String(Number(val.toFixed(6)));
  }
  if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE';
  return val;
}

export function parseCsvToGrid(csvText: string): {
  cells: Record<string, string>;
  rowCount: number;
  colCount: number;
} {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  const normalized = csvText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (inQuotes) {
      if (ch === '"' && normalized[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  const cells: Record<string, string> = {};
  let maxCol = 0;
  for (let r = 0; r < rows.length; r++) {
    const curRow = rows[r];
    if (curRow.length > maxCol) maxCol = curRow.length;
    for (let c = 0; c < curRow.length; c++) {
      const value = curRow[c];
      if (value !== '') {
        cells[formatCellRef(c, r)] = value;
      }
    }
  }

  return {
    cells,
    rowCount: Math.max(25, rows.length + 5),
    colCount: Math.max(10, maxCol + 2),
  };
}

export function gridToCsv(
  cells: Record<string, string>,
  rowCount: number,
  colCount: number,
  evaluateFormulas = true
): string {
  const memo = new Map<string, CellScalar>();
  const lines: string[] = [];
  let lastNonEmptyRow = -1;

  for (let r = 0; r < rowCount; r++) {
    for (let c = 0; c < colCount; c++) {
      const raw = cells[formatCellRef(c, r)];
      if (raw && raw !== '') lastNonEmptyRow = r;
    }
  }
  const effectiveRows = Math.max(1, lastNonEmptyRow + 1);

  for (let r = 0; r < effectiveRows; r++) {
    const vals: string[] = [];
    for (let c = 0; c < colCount; c++) {
      const ref = formatCellRef(c, r);
      const raw = cells[ref] ?? '';
      const val =
        evaluateFormulas && raw.startsWith('=')
          ? formatSheetValue(evaluateSheetCell(ref, cells, new Set(), memo))
          : raw;
      if (/[",\n]/.test(val)) {
        vals.push(`"${val.replace(/"/g, '""')}"`);
      } else {
        vals.push(val);
      }
    }
    while (vals.length > 1 && vals[vals.length - 1] === '') {
      vals.pop();
    }
    lines.push(vals.join(','));
  }
  return lines.join('\n');
}
