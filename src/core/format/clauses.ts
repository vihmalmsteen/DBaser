import type { Atom } from './atoms';
import { isAtom, isParen, type Node } from './nodes';

// ---------------------------------------------------------------------------------------------------------------------
// As partes de uma consulta: onde começa cada cláusula (SELECT, FROM, LEFT JOIN, WHERE...) e como o conteúdo dela é disposto.
// ---------------------------------------------------------------------------------------------------------------------

export type ClauseType =
  /** O que vem antes da primeira cláusula: `EXPLAIN`, um parêntese. */
  | 'lead'
  /** Itens separados por vírgula. */
  | 'list'
  /** Condições separadas por AND/OR. */
  | 'condition'
  | 'from'
  | 'join'
  | 'values'
  | 'with'
  /** WHEN MATCHED ... THEN, no MERGE. */
  | 'when'
  /** UNION, INTERSECT... */
  | 'set'
  | 'plain';

export interface Clause {
  type: ClauseType;
  /** A palavra que a identifica: SELECT, LIMIT, CONFLICT... */
  key: string;
  head: Node[];
  body: Node[];
}

/** A palavra em `nodes[i]`, em maiúsculas; vazio se não é uma, ou se é parte de um nome com ponto. */
export const wordAt = (nodes: Node[], i: number): string => {
  const n = nodes[i];
  return isAtom(n) && n.kind === 'word' && !n.dotted ? n.up : '';
};
const opens = (n: Node | undefined): boolean => isParen(n) && n.open.text === '(';
const upAt = (nodes: Node[], i: number): string => {
  const n = nodes[i];
  return isAtom(n) ? n.up : '';
};

const JOIN_WORDS = new Set('NATURAL LEFT RIGHT FULL INNER CROSS OUTER ASOF POSITIONAL SEMI ANTI GLOBAL HASH LOOP MERGE REMOTE'.split(' '));
const SELECT_WORDS = new Set('ALL DISTINCT DISTINCTROW SQL_CALC_FOUND_ROWS SQL_NO_CACHE STRAIGHT_JOIN HIGH_PRIORITY'.split(' '));
const INSERT_WORDS = new Set('OR REPLACE IGNORE ABORT FAIL ROLLBACK LOW_PRIORITY HIGH_PRIORITY DELAYED INTO OVERWRITE TABLE'.split(' '));
/** Depois destas (ou de uma vírgula, ou de um operador) vem um valor ou um nome, e não uma cláusula. */
const EXPECT_VALUE = new Set('SELECT BY AND OR ON WHERE NOT AS SET HAVING DISTINCT FROM JOIN IN INTO UPDATE TABLE LIKE BETWEEN WHEN THEN ELSE'.split(' '));
const PAGING_WORDS = new Set('OFFSET ROWS ROW ONLY NEXT FIRST PERCENT WITH TIES'.split(' '));

export function splitClauses(nodes: Node[]): Clause[] {
  const out: Clause[] = [];
  let first = '';
  let seen = new Set<string>();
  const current = (): Clause | undefined => out[out.length - 1];

  for (let i = 0; i < nodes.length; ) {
    const hit = match(i);
    if (hit) {
      const head = nodes.slice(i, i + hit.n);
      // as condições do MERGE e o alvo do ON CONFLICT têm nomes no meio: neles só vale o que já foi marcado
      if (hit.type !== 'when' && hit.key !== 'CONFLICT') for (const a of head) if (isAtom(a) && a.kind === 'word') a.role = 'keyword';
      if (hit.type === 'set') seen = new Set();
      else seen.add(hit.key);
      if (!first && hit.type !== 'with') first = hit.key;
      out.push({ type: hit.type, key: hit.key, head, body: [] });
      i += hit.n;
      if (hit.type === 'when') {
        while (i < nodes.length && !(wordAt(nodes, i) === 'WHEN' && match(i)) && !['OUTPUT', 'RETURNING', 'OPTION'].includes(wordAt(nodes, i))) current()!.body.push(nodes[i++]!);
      }
      continue;
    }
    if (!current()) out.push({ type: 'lead', key: '', head: [], body: [] });
    const n = nodes[i]!;
    if (isAtom(n) && ['LIMIT', 'OFFSET', 'FETCH'].includes(current()!.key) && PAGING_WORDS.has(wordAt(nodes, i))) n.role = 'keyword';
    current()!.body.push(n);
    i++;
  }
  return out;

  function match(i: number): { n: number; type: ClauseType; key: string } | undefined {
    const w = (k: number): string => wordAt(nodes, i + k);
    const u = w(0);
    if (!u) return undefined;
    const cur = current();
    const prev = nodes[i - 1];
    const next = nodes[i + 1];
    const before = wordAt(nodes, i - 1);
    /** Onde cabe uma cláusula: palavras que também são nomes (`limit`, `offset`, `output`) só contam aqui. */
    const free =
      !EXPECT_VALUE.has(before) && !(isAtom(prev) && (prev.up === ',' || (prev.kind === 'op' && prev.up !== '*'))) && !!next && !(isAtom(next) && ([',', ')', ';', '.', ':'].includes(next.up) || (next.kind === 'op' && next.up !== '*')));
    const starts = !cur || cur.type === 'lead' || cur.type === 'with';
    const hit = (n: number, type: ClauseType, key = u) => ({ n, type, key });

    switch (u) {
      case 'SELECT': {
        let n = 1;
        for (;;) {
          if (SELECT_WORDS.has(w(n))) {
            n++;
            if (w(n - 1) === 'DISTINCT' && w(n) === 'ON' && opens(nodes[i + n + 1])) n += 2;
          } else if (w(n) === 'TOP' && nodes[i + n + 1] && (opens(nodes[i + n + 1]) || /^(?:number|var)$/.test((nodes[i + n + 1] as Atom).kind))) {
            n += 2;
            if (w(n) === 'PERCENT') n++;
            if (w(n) === 'WITH' && w(n + 1) === 'TIES') n += 2;
          } else return hit(n, 'list');
        }
      }
      case 'FROM':
        return before === 'DISTINCT' && ['IS', 'NOT'].includes(wordAt(nodes, i - 2)) ? undefined : hit(1, 'from');
      case 'WHERE':
      case 'HAVING':
        return hit(1, 'condition');
      case 'QUALIFY':
        return free ? hit(1, 'condition') : undefined;
      case 'GROUP':
      case 'ORDER':
      case 'PARTITION':
      case 'CLUSTER':
      case 'SORT':
      case 'DISTRIBUTE':
        return w(1) === 'BY' ? hit(2, 'list') : w(1) === 'SIBLINGS' && w(2) === 'BY' ? hit(3, 'list') : undefined;
      case 'ROWS':
      case 'RANGE':
      case 'GROUPS':
        // a moldura de uma janela: OVER (ORDER BY id ROWS BETWEEN 2 PRECEDING AND CURRENT ROW)
        return cur && ['ORDER', 'PARTITION'].includes(cur.key) && (['BETWEEN', 'UNBOUNDED', 'CURRENT'].includes(w(1)) || w(2) === 'PRECEDING') && !EXPECT_VALUE.has(before) && !(isAtom(prev) && prev.up === ',') ? hit(1, 'plain') : undefined;
      case 'LIMIT':
        return free ? hit(1, 'plain') : undefined;
      case 'OFFSET':
        return free && cur?.key !== 'LIMIT' ? hit(1, 'plain') : undefined;
      case 'FETCH':
        return ['NEXT', 'FIRST'].includes(w(1)) && cur?.key !== 'OFFSET' ? hit(1, 'plain') : undefined;
      case 'FOR':
        return cur && ['UPDATE', 'SHARE', 'NO', 'KEY', 'XML', 'JSON', 'BROWSE'].includes(w(1)) && !['INDEX', 'LATERAL'].includes(before) ? hit(2, 'plain') : undefined;
      case 'OPTION':
        return cur && opens(next) ? hit(1, 'plain') : undefined;
      case 'WINDOW':
        return free && w(2) === 'AS' ? hit(1, 'list') : undefined;
      case 'UNION':
      case 'INTERSECT':
      case 'EXCEPT':
      case 'MINUS': {
        if ((isAtom(prev) && prev.up === '*') || !cur || (u === 'MINUS' && !(['SELECT', 'ALL'].includes(w(1)) || opens(next)))) return undefined;
        let n = 1;
        while (['ALL', 'DISTINCT', 'BY', 'NAME'].includes(w(n))) n++;
        return hit(n, 'set');
      }
      case 'WITH':
        return (starts || cur?.key === 'INSERT') && !isParen(next) && (w(1) === 'RECURSIVE' || w(2) === 'AS' || opens(nodes[i + 2])) ? hit(w(1) === 'RECURSIVE' && w(2) !== 'AS' ? 2 : 1, 'with') : undefined;
      case 'INSERT':
      case 'REPLACE': {
        if (!starts || (u === 'REPLACE' && w(1) !== 'INTO')) return undefined;
        let n = 1;
        while (INSERT_WORDS.has(w(n))) n++;
        return hit(n, 'plain', 'INSERT');
      }
      case 'VALUES':
        return (starts || first === 'INSERT' || opens(next)) && cur?.key !== 'DUPLICATE' && before !== 'DEFAULT' && !(isAtom(prev) && (prev.kind === 'op' || prev.up === ',')) && next ? hit(1, 'values') : undefined;
      case 'INTO':
        return cur?.key === 'SELECT' ? hit(1, 'plain') : undefined;
      case 'UPDATE':
        if (!starts || opens(next)) return undefined;
        return w(1) === 'SET' ? hit(2, 'list', 'SET') : hit(w(1) === 'ONLY' ? 2 : 1, 'plain');
      case 'SET':
        return (seen.has('UPDATE') || first === 'INSERT') && !seen.has('SET') && !seen.has('VALUES') ? hit(1, 'list') : undefined;
      case 'DELETE':
        return starts ? hit(w(1) === 'FROM' ? 2 : 1, 'plain') : undefined;
      case 'MERGE':
        if (starts) return hit(w(1) === 'INTO' ? 2 : 1, 'plain');
        break;
      case 'USING':
        if (cur?.key === 'MERGE') return hit(1, 'join');
        return cur && ['DELETE', 'PIVOT'].includes(first) && cur.type !== 'join' ? hit(1, 'list') : undefined;
      case 'ON': {
        if (w(1) === 'DUPLICATE' && w(2) === 'KEY' && w(3) === 'UPDATE') return hit(4, 'list', 'DUPLICATE');
        if (w(1) === 'CONFLICT') {
          for (let k = 2; i + k < nodes.length; k++) {
            if (w(k) === 'DO' && w(k + 1) === 'NOTHING') return hit(k + 2, 'plain', 'CONFLICT');
            if (w(k) === 'DO' && w(k + 1) === 'UPDATE' && w(k + 2) === 'SET') return hit(k + 3, 'list', 'CONFLICT');
          }
        }
        return first === 'PIVOT' && cur?.type !== 'join' ? hit(1, 'list') : undefined;
      }
      case 'WHEN': {
        if (first !== 'MERGE' || !(w(1) === 'MATCHED' || (w(1) === 'NOT' && w(2) === 'MATCHED'))) return undefined;
        for (let k = 2; i + k < nodes.length; k++) if (w(k) === 'THEN') return hit(k + 1, 'when');
        return undefined;
      }
      case 'RETURNING':
        return free ? hit(1, 'list') : undefined;
      case 'OUTPUT':
        return free && ['INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(first) ? hit(1, 'list') : undefined;
      case 'PIVOT':
      case 'UNPIVOT':
        if (starts && !opens(next)) return hit(1, 'plain', 'PIVOT');
        return cur && opens(next) ? hit(1, 'plain', 'PIVOTED') : undefined;
      case 'LATERAL':
        if (w(1) === 'VIEW') return hit(w(2) === 'OUTER' ? 3 : 2, 'plain');
    }

    if ((JOIN_WORDS.has(u) || u === 'JOIN' || u === 'STRAIGHT_JOIN') && cur && cur.key !== 'SELECT' && cur.type !== 'lead' && !(u !== 'JOIN' && opens(next))) {
      for (let k = 0; k < 5; k++) {
        if (w(k) === 'JOIN' || w(k) === 'APPLY' || w(k) === 'STRAIGHT_JOIN') return hit(w(k + 1) === 'LATERAL' ? k + 2 : k + 1, 'join');
        if (!JOIN_WORDS.has(w(k))) break;
      }
    }
    return undefined;
  }
}

export const isComma = (nodes: Node[], i: number): boolean => upAt(nodes, i) === ',';
