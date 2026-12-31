import type { Atom } from './atoms';

// ---------------------------------------------------------------------------------------------------------------------
// As peças em árvore: cada par de parênteses (ou colchetes, ou chaves) e cada expressão CASE ... END vira um nó só, para que
// quem monta a estrutura veja as partes do comando sem se perder no que está dentro delas.
// ---------------------------------------------------------------------------------------------------------------------

export interface Paren {
  kind: 'paren';
  open: Atom;
  body: Node[];
  close: Atom;
}

export interface CaseNode {
  kind: 'case';
  open: Atom;
  head: Node[];
  branches: { when: Atom; condition: Node[]; then?: Atom; value: Node[] }[];
  otherwise?: Atom;
  other: Node[];
  close: Atom;
}

export type Node = Atom | Paren | CaseNode;

export const isParen = (n: Node | undefined): n is Paren => n?.kind === 'paren';
export const isAtom = (n: Node | undefined): n is Atom => !!n && n.kind !== 'paren' && n.kind !== 'case';
export const firstAtom = (n: Node): Atom => (isAtom(n) ? n : n.open);
export const lastAtom = (n: Node): Atom => (isAtom(n) ? n : n.close);

const PAIR: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

/** Monta os pares. Um que não fecha antes do `;` (ou fecha sem ter aberto) fica como peça solta. */
export function nest(atoms: Atom[]): Node[] {
  const matching = new Map<number, number>();
  let stack: number[] = [];
  for (const [i, a] of atoms.entries()) {
    if (a.kind === 'raw' || a.kind === 'delimiter' || a.up === ';') stack = [];
    if (a.kind !== 'sym') continue;
    if (PAIR[a.text]) stack.push(i);
    else if (a.text === ')' || a.text === ']' || a.text === '}') {
      const top = stack[stack.length - 1];
      if (top !== undefined && PAIR[atoms[top]!.text] === a.text) matching.set(stack.pop()!, i);
    }
  }
  const build = (from: number, to: number): Node[] => {
    const out: Node[] = [];
    for (let i = from; i < to; i++) {
      const close = matching.get(i);
      if (close === undefined) out.push(atoms[i]!);
      else {
        out.push({ kind: 'paren', open: atoms[i]!, body: build(i + 1, close), close: atoms[close]! });
        i = close;
      }
    }
    return cases(out);
  };
  return build(0, atoms.length);
}

const word = (n: Node | undefined): string => (isAtom(n) && n.kind === 'word' && !n.dotted ? n.up : '');

/** Junta cada CASE ... END de expressão. O CASE de uma rotina (com `;` dentro, ou END CASE) é um comando, e fica solto. */
function cases(nodes: Node[]): Node[] {
  if (!nodes.some((n) => word(n) === 'CASE')) return nodes;
  const out: Node[] = [];
  const open: { at: number; expression: boolean }[] = [];
  for (const n of nodes) {
    out.push(n);
    const w = word(n);
    if (isAtom(n) && (n.up === ';' || n.kind === 'raw' || n.kind === 'delimiter')) for (const o of open) o.expression = false;
    else if (w === 'CASE' && word(out[out.length - 2]) !== 'END') open.push({ at: out.length - 1, expression: true });
    else if (w === 'END' && open.length) {
      const o = open.pop()!;
      if (o.expression) out.push(caseNode(out.splice(o.at)));
    }
  }
  return out;
}

function caseNode(nodes: Node[]): CaseNode {
  const node: CaseNode = { kind: 'case', open: nodes[0] as Atom, head: [], branches: [], other: [], close: nodes[nodes.length - 1] as Atom };
  let into = node.head;
  for (const n of nodes.slice(1, -1)) {
    const w = word(n);
    const branch = node.branches[node.branches.length - 1];
    if (w === 'WHEN') {
      node.branches.push({ when: n as Atom, condition: [], value: [] });
      into = node.branches[node.branches.length - 1]!.condition;
    } else if (w === 'THEN' && branch && !branch.then) {
      branch.then = n as Atom;
      into = branch.value;
    } else if (w === 'ELSE' && !node.otherwise) {
      node.otherwise = n as Atom;
      into = node.other;
    } else into.push(n);
  }
  return node;
}
