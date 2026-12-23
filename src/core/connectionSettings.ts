import { createHash } from 'node:crypto';
import type { ConnectionConfig, ConnectionFolder } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// As conexões e pastas como ficam no settings.json do usuário (`dbaser.connections`, `dbaser.connectionFolders`). É um arquivo que a
// pessoa edita à mão e que o Settings Sync traz de outra máquina: nada do que vem dele é garantido. Sem `vscode`: roda nos testes.
// ---------------------------------------------------------------------------------------------------------------------

export interface ReadList<T> {
  items: T[];
  /** O que não deu para entender: não aparece na árvore, mas volta para o arquivo ao gravar (não se apaga o que a pessoa escreveu). */
  rejected: unknown[];
}

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

/** Um id que serve de chave no cofre e de endereço na árvore (`#` separa o banco de uma conexão derivada). */
const validId = (v: unknown): string | undefined => (typeof v === 'string' && /^[\w.-]+$/.test(v) ? v : undefined);

/** Entrada escrita à mão, sem id (ou copiada, com o id da outra): um id que é sempre o mesmo, em qualquer janela ou máquina. */
const derivedId = (...parts: string[]): string => `manual-${createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 24)}`;

function idFor(raw: Raw, taken: ReadonlySet<string>, ...parts: string[]): string {
  const own = validId(raw.id);
  if (own && !taken.has(own)) return own;
  let id = derivedId(...parts);
  for (let n = 2; taken.has(id); n++) id = derivedId(...parts, String(n));
  return id;
}

/** Os drivers esperam texto (ou lista de textos): `"port": 5432` e `"ssh": true`, escritos à mão, valem como `"5432"` e `"true"`. */
function optionsOf(raw: unknown): ConnectionConfig['options'] {
  const out: ConnectionConfig['options'] = {};
  if (!isRecord(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) out[key] = value.filter((v): v is string => typeof v === 'string');
    else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') out[key] = String(value);
  }
  return out;
}

export function readConnections(value: unknown): ReadList<ConnectionConfig> {
  const items: ConnectionConfig[] = [];
  const rejected: unknown[] = [];
  const taken = new Set<string>();
  for (const raw of Array.isArray(value) ? value : []) {
    const name = isRecord(raw) ? text(raw.name) : undefined;
    const kind = isRecord(raw) ? text(raw.kind) : undefined;
    if (!isRecord(raw) || !name || !kind) {
      rejected.push(raw);
      continue;
    }
    const id = idFor(raw, taken, kind, name);
    taken.add(id);
    const folder = text(raw.folder);
    const secretStorage = Array.isArray(raw.secretStorage) ? [...new Set(raw.secretStorage.filter((k): k is string => typeof k === 'string'))] : [];
    items.push({ id, name, kind, options: optionsOf(raw.options), ...(folder ? { folder } : {}), ...(secretStorage.length > 0 ? { secretStorage } : {}) });
  }
  return { items, rejected };
}

export function readFolders(value: unknown): ReadList<ConnectionFolder> {
  const items: ConnectionFolder[] = [];
  const rejected: unknown[] = [];
  const taken = new Set<string>();
  for (const raw of Array.isArray(value) ? value : []) {
    const name = isRecord(raw) ? text(raw.name) : undefined;
    if (!isRecord(raw) || !name) {
      rejected.push(raw);
      continue;
    }
    const parent = text(raw.parent);
    const id = idFor(raw, taken, 'folder', parent ?? '', name);
    taken.add(id);
    items.push({ id, name, ...(parent ? { parent } : {}) });
  }
  return { items: withoutCycles(items), rejected };
}

/** Pastas que apontam umas para as outras em círculo sumiriam da árvore (nenhuma está na raiz): a que fecha o círculo vai para a raiz. */
function withoutCycles(folders: ConnectionFolder[]): ConnectionFolder[] {
  const parentOf = new Map(folders.map((f) => [f.id, f.parent]));
  return folders.map((f) => {
    const seen = new Set([f.id]);
    for (let p = parentOf.get(f.id); p; p = parentOf.get(p)) {
      if (p === f.id) {
        parentOf.set(f.id, undefined);
        const { parent: _cut, ...root } = f;
        return root;
      }
      if (seen.has(p)) break; // o círculo está mais acima: quem está nele é que se solta
      seen.add(p);
    }
    return f;
  });
}

/** Junta o que só está em `extra` (pelo id) ao fim de `base`. */
export function mergeById<T extends { id: string }>(base: readonly T[], extra: readonly T[]): T[] {
  const known = new Set(base.map((x) => x.id));
  return [...base, ...extra.filter((x) => !known.has(x.id))];
}
