import type { Node } from 'acorn';
import { parseShell, SHELL_HELPERS, translateShellCommands } from './mongoShell';

// ---------------------------------------------------------------------------------------------------------------------
// "Este script do Mongo só lê?" — para o servidor MCP executar sem pedir confirmação. O shell roda JavaScript num `vm` que NÃO é
// barreira de segurança (ver mongoShell.ts), então isto não tenta adivinhar o que um JavaScript qualquer faz: aceita só um formato
// fechado e recusa todo o resto (a pessoa confirma).
//
//   db.<coleção>.find(<dados>, <dados>).sort(<dados>).limit(10)      db.getCollection("x").aggregate([<dados>…]).toArray()
//   db.<coleção>.findOne / count / countDocuments / estimatedDocumentCount / distinct / getIndexes
//   db.getCollectionNames() · db.getName() · db.stats() · use <banco> · show dbs · show collections
//
// "<dados>" = literais (texto, número, booleano, null, regex), objetos e listas de literais e os construtores do shell
// (`ObjectId("…")`, `ISODate("…")`…). Nada de funções, variáveis, `[]` computado ou acesso a propriedades fora da lista. Operadores
// que executam JavaScript no servidor ($where, $function, $accumulator) ou gravam ($out, $merge) também ficam de fora.
// ---------------------------------------------------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const FORBIDDEN_KEYS = new Set(['$where', '$function', '$accumulator', '$out', '$merge']);

type Shape = 'db' | 'collection' | 'cursor' | 'value';

/** Métodos que só leem, por tipo de objeto, e o que devolvem. */
const DB_METHODS: Record<string, Shape> = { getCollection: 'collection', getSiblingDB: 'db', getCollectionNames: 'value', getName: 'value', stats: 'value' };
const COLLECTION_METHODS: Record<string, Shape> = {
  find: 'cursor', aggregate: 'cursor', findOne: 'value', count: 'value', countDocuments: 'value', estimatedDocumentCount: 'value',
  distinct: 'value', getIndexes: 'value', getName: 'value', getFullName: 'value',
};
const CURSOR_METHODS: Record<string, Shape> = {
  sort: 'cursor', limit: 'cursor', skip: 'cursor', project: 'cursor', hint: 'cursor', batchSize: 'cursor', maxTimeMS: 'cursor',
  collation: 'cursor', toArray: 'value', itcount: 'value', explain: 'value',
};
/**
 * O que `db.<nome>` NÃO pode ser como coleção: os métodos do `db` e da coleção do shell e o que todo objeto herda (`constructor`…).
 * Coleções com esses nomes continuam acessíveis por `db.getCollection("nome")`.
 */
const RESERVED = new Set([
  ...Object.keys(DB_METHODS), ...Object.keys(COLLECTION_METHODS), 'runCommand', 'adminCommand', 'createCollection', 'dropDatabase', 'insertOne',
  'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete',
  'createIndex', 'dropIndex', 'drop', 'bulkWrite', 'rename', 'renameCollection', 'then',
]);
const safeName = (name: string) => !RESERVED.has(name) && !(name in Object.prototype) && !name.startsWith('__') && name !== 'prototype';

const keyName = (key: Any): string | undefined =>
  key.type === 'Identifier' ? key.name : key.type === 'Literal' && (typeof key.value === 'string' || typeof key.value === 'number') ? String(key.value) : undefined;

/** Só dados: literais, objetos/listas de dados e os construtores do shell com argumentos que também são dados. */
function isData(node: Any): boolean {
  switch (node?.type) {
    case 'Literal':
      return true;
    case 'TemplateLiteral':
      return node.expressions.length === 0;
    case 'UnaryExpression':
      return (node.operator === '-' || node.operator === '+') && node.argument.type === 'Literal' && (typeof node.argument.value === 'number' || typeof node.argument.value === 'bigint');
    case 'ArrayExpression':
      return node.elements.every((e: Any) => e === null || isData(e));
    case 'ObjectExpression':
      return node.properties.every((p: Any) => {
        if (p.type !== 'Property' || p.kind !== 'init' || p.method || p.shorthand || p.computed) return false;
        const name = keyName(p.key);
        return name !== undefined && !FORBIDDEN_KEYS.has(name) && name !== '__proto__' && isData(p.value);
      });
    case 'CallExpression':
    case 'NewExpression':
      return node.callee.type === 'Identifier' && SHELL_HELPERS.has(node.callee.name) && node.arguments.every(isData);
    default:
      return false;
  }
}

const stringArg = (args: Any[]) => args.length === 1 && args[0].type === 'Literal' && typeof args[0].value === 'string';

/** O que a expressão é (banco, coleção, cursor, valor), ou `undefined` se ela sai do formato aceito. */
function shapeOf(node: Any): Shape | undefined {
  switch (node?.type) {
    case 'Identifier':
      return node.name === 'db' ? 'db' : undefined;
    case 'AwaitExpression':
      return shapeOf(node.argument);
    case 'MemberExpression': {
      if (node.computed || node.optional || node.property.type !== 'Identifier') return undefined;
      const owner = shapeOf(node.object);
      return (owner === 'db' || owner === 'collection') && safeName(node.property.name) ? 'collection' : undefined;
    }
    case 'CallExpression': {
      if (node.optional) return undefined;
      const callee = node.callee;
      if (callee.type === 'Identifier') return (callee.name === '__showDbs' || callee.name === '__showCollections') && node.arguments.length === 0 ? 'value' : undefined;
      if (callee.type !== 'MemberExpression' || callee.computed || callee.optional || callee.property.type !== 'Identifier') return undefined;
      if (!node.arguments.every(isData)) return undefined;
      const method: string = callee.property.name;
      const owner = shapeOf(callee.object);
      const table = owner === 'db' ? DB_METHODS : owner === 'collection' ? COLLECTION_METHODS : owner === 'cursor' ? CURSOR_METHODS : undefined;
      if (!table || !Object.hasOwn(table, method)) return undefined;
      if (owner === 'db' && (method === 'getCollection' || method === 'getSiblingDB') && !stringArg(node.arguments)) return undefined;
      return table[method];
    }
    default:
      return undefined;
  }
}

/** Um comando do script: uma expressão no formato aceito, ou `db = db.getSiblingDB("x")` (o `use x` traduzido). */
function statementOk(node: Node): boolean {
  const s = node as Any;
  if (s.type === 'EmptyStatement') return true;
  if (s.type !== 'ExpressionStatement') return false;
  const e = s.expression;
  if (e.type === 'AssignmentExpression') return e.operator === '=' && e.left.type === 'Identifier' && e.left.name === 'db' && shapeOf(e.right) === 'db';
  return shapeOf(e) !== undefined;
}

/** O script do shell do Mongo só lê (e cabe no formato que dá para verificar)? */
export function mongoOnlyReads(script: string): boolean {
  try {
    const ast = parseShell(translateShellCommands(script));
    return ast.body.length > 0 && ast.body.every(statementOk);
  } catch {
    return false; // erro de sintaxe: o shell vai recusar mesmo; não é "leitura"
  }
}
