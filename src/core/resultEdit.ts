// Edição direta no resultado de uma consulta: quando o SELECT lê uma tabela só e traz a chave primária inteira, a grade
// do resultado (painel de resultados e saída de notebook) edita as células, insere e apaga linhas como a aba de dados.
// Aqui só o formato do que a extensão manda à webview junto do resultado (a análise do SQL e a gravação ficam em
// `selectSource.ts` e na camada da extensão).

export interface ResultEditColumn {
  /** Nome da coluna como veio no resultado (`result.columns[i].name`): é por ele que a webview acha a coluna. */
  name: string;
  /** Coluna da tabela a que ela corresponde. Ausente = coluna calculada ou renomeada (`upper(x)`, `x AS y`): só leitura. */
  column?: string;
  type: string;
  family: string;
  nullable: boolean;
  pk: boolean;
  auto: boolean;
  /** Pode ser editada na grade (mapeada para uma coluna da tabela que aceita edição). */
  editable: boolean;
  /** Valores que a coluna aceita (ENUM, CHECK em lista): a grade os oferece numa lista ao editar. */
  values?: string[];
}

export interface ResultEdit {
  /** A tabela de onde as linhas vêm (`path` é o que o dialeto cita; `label` é o texto para a pessoa). */
  table: { path: string[]; label: string };
  /** Colunas da chave primária da tabela, com o nome que têm no resultado (todas presentes e sem renomear). */
  primaryKey: string[];
  /** Uma entrada por coluna do resultado, na mesma ordem de `result.columns`. */
  columns: ResultEditColumn[];
  canInsert: boolean;
  canDelete: boolean;
}

/**
 * Chaves estrangeiras das linhas de um resultado de uma tabela só (vale também quando ele não se edita: sem a chave primária, view...):
 * a grade mostra o ícone de relacionamento nas colunas delas e espia o registro referenciado, como na aba de dados. Só entra a chave cujas
 * colunas estão TODAS no resultado; os nomes de `fks[].columns` e `incoming[].refColumns` são os do RESULTADO (é por eles que a página acha
 * os valores), o resto é da tabela. A ordem das listas é a que a página usa para dizer qual relação quer (o índice).
 */
export interface ResultRelations {
  table: { path: string[]; label: string };
  /** Saindo destas linhas: `columns` (do resultado) → `refColumns` de `refPath`. `label`/`refTable` são o texto para a pessoa. */
  fks: { columns: string[]; label: string; refTable: string; refColumns: string[]; refPath: string[] }[];
  /** Chegando nestas linhas: `columns` de `path` apontam para `refColumns` (do resultado). */
  incoming: { refColumns: string[]; label: string; path: string[]; columns: string[] }[];
}
