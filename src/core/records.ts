import type { ChangeSet, SortKey } from './table';
import type { JsonValue, NodeRef } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// Dados editáveis que não são tabelas SQL: documentos de uma coleção do MongoDB e elementos de uma chave do Redis (campos de um
// hash, itens de uma lista, membros de um conjunto...). O driver devolve uma página já no formato da aba de dados (colunas com tipo e
// "família" para validar o que se digita) e aplica as alterações pendentes no mesmo formato do SQL (`ChangeSet`), de modo que a
// grade e a aba são as mesmas dos bancos relacionais.
// ---------------------------------------------------------------------------------------------------------------------

/** A coluna como a grade precisa: `family` decide a validação do que se digita (`text`, `int`, `float`, `decimal`, `bool`). */
export interface RecordColumn {
  name: string;
  type: string;
  family: 'text' | 'int' | 'float' | 'decimal' | 'bool';
  nullable: boolean;
  /** Identifica o registro (o `_id` do Mongo, o campo de um hash...). */
  pk: boolean;
  /** Pode ficar em branco ao inserir (o banco gera). */
  auto: boolean;
  editable: boolean;
  /** Valores que o campo aceita (enum do validador da coleção no MongoDB): a grade os oferece numa lista ao editar. */
  values?: string[];
}

export interface RecordRequest {
  /** O que a pessoa digitou no campo de filtro (o Mongo lê como `{ campo: valor }`; o Redis, como um texto que o registro contém). */
  filter: string;
  sort: SortKey[];
  /** Página, a partir de 0. */
  page: number;
  pageSize: number;
}

export interface RecordPage {
  columns: RecordColumn[];
  rows: JsonValue[][];
  primaryKey: string[];
  hasNext: boolean;
  /** Os dados não podem ser editados (view do Mongo, stream do Redis...): o motivo aparece na aba. */
  readOnlyReason?: string;
  /** Inserir e excluir linhas fazem sentido? (Uma chave string do Redis tem uma linha só.) Padrão: sim. */
  canInsert?: boolean;
  canDelete?: boolean;
  /** Dica do campo de filtro. */
  placeholder?: string;
  /** Aviso sob a barra de ferramentas (tipo e TTL da chave, "mostrando só os primeiros…"). */
  notice?: string;
  durationMs: number;
}

export interface RecordStore {
  /** Uma página de registros de `ref` (coleção ou chave). */
  read(ref: NodeRef, request: RecordRequest): Promise<RecordPage>;
  /** Aplica as alterações pendentes. Devolve quantas operações foram feitas; recusa (sem gravar nada, quando dá) se algo não confere. */
  write(ref: NodeRef, changes: ChangeSet): Promise<{ changes: number }>;
  /** Nome da aba (o padrão é o fim do caminho). */
  title?(ref: NodeRef): string;
}

/** Texto a partir de um valor (para "contém" no filtro do Redis e mensagens). */
export const textOf = (v: JsonValue | undefined): string => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
