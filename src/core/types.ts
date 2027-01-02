import type { RecordStore } from './records';
import type { ErdModel } from './erd';
import type { SplitOptions } from './sql';

/** Tipos do núcleo. Nada aqui pode importar `vscode`: o núcleo tem que rodar em Node puro (testes, CLI, MCP). */

/**
 * Valor já seguro para JSON (é o que trafega até a webview).
 * Inteiros de 64 bits, decimais e datas podem chegar como texto, para não perder precisão: quem exibe deve decidir
 * alinhamento/formatação pelo `Column.type`, não pelo tipo do valor em JS.
 */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface Column {
  name: string;
  /** Tipo como o banco o chama (BIGINT, varchar(20), ...). */
  type: string;
}

export interface QueryResult {
  columns: Column[];
  rows: JsonValue[][];
  /** Linhas devolvidas em `rows` (pode ser menor que o total se `truncated`). */
  rowCount: number;
  truncated: boolean;
  durationMs: number;
  /** Para comandos sem result set (INSERT/UPDATE/DDL). */
  message?: string;
  /** Linhas afetadas por um INSERT/UPDATE/DELETE (comandos sem result set), quando o driver sabe. */
  affected?: number;
}

export interface ExecuteOptions {
  /** Teto de linhas devolvidas. */
  maxRows?: number;
}

export type NodeKind =
  | 'database'
  | 'schema'
  | 'table'
  | 'view'
  | 'column'
  | 'folder'
  | 'collection'
  | 'key'
  // objetos que só a árvore em detalhe (`Driver.browse`) mostra:
  | 'procedure'
  | 'function'
  | 'sequence'
  | 'type'
  | 'trigger'
  | 'event'
  | 'server';

/** Endereço de um nó na árvore de schema; o driver sabe interpretar o próprio `path`. */
export interface NodeRef {
  kind: NodeKind;
  path: string[];
  /** O que "Copiar nome" copia, quando não é o `path` unido por ponto (ex.: o nome inteiro de uma chave Redis). */
  copyText?: string;
  /** Dados extras que o próprio driver quer ter à mão (ex.: o tipo de uma chave Redis). */
  meta?: Record<string, string>;
}

export interface TreeNode {
  ref: NodeRef;
  label: string;
  description?: string;
  /** Texto de ajuda ao passar o mouse (o que a descrição abrevia, ou de onde vem o número). */
  tooltip?: string;
  hasChildren: boolean;
  /**
   * Os filhos (e as ações) deste nó pertencem a uma conexão derivada `<conexão>#<scope>`: o gerenciador abre uma sessão
   * própria para ele. Usado quando o banco não deixa trocar de banco dentro da sessão (PostgreSQL).
   */
  scope?: string;
}

/** Coluna de uma tabela, como o banco a declara. */
export interface TableColumn {
  name: string;
  /** Tipo declarado (integer, varchar(20), numeric(10,2)...). */
  type: string;
  nullable: boolean;
  primaryKey: boolean;
  /** Tem valor padrão, é identity/serial/auto_increment: pode ficar de fora de um INSERT. */
  auto: boolean;
  /** Coluna calculada (GENERATED/computed): o banco não deixa gravar. */
  generated: boolean;
  /**
   * Valores que a coluna aceita (tipo ENUM, ou restrição CHECK que é uma lista: `IN (...)`, `= ANY (ARRAY[...])`, `a OR b`), em
   * texto e na ordem do banco. A grade os oferece numa lista ao editar. Ausente = texto livre. Ver `core/allowedValues.ts`.
   */
  values?: string[];
}

/** Chave estrangeira: `columns` desta tabela apontam para `refColumns` de `refPath`. */
export interface ForeignKey {
  name: string;
  columns: string[];
  /** Caminho da tabela referenciada, no formato do driver (ex.: [esquema, tabela]). */
  refPath: string[];
  refColumns: string[];
}

/** Chave estrangeira de OUTRA tabela que aponta para esta. */
export interface IncomingKey {
  name: string;
  /** Tabela que referencia. */
  path: string[];
  /** Colunas na tabela que referencia. */
  columns: string[];
  /** Colunas desta tabela que são referenciadas. */
  refColumns: string[];
}

export interface TableInfo {
  /** Caminho da tabela/view, no formato do driver. */
  path: string[];
  columns: TableColumn[];
  primaryKey: string[];
  foreignKeys: ForeignKey[];
  incoming: IncomingKey[];
  /** Preenchido quando não dá para editar os dados (view, arquivo, sem chave primária...). */
  readOnlyReason?: string;
}

/** O DDL de uma tabela/view como o banco o guarda, em peças que o diagrama junta na ordem certa. */
export interface TableDdl {
  /** Antes do CREATE: sequências e o que o CREATE precisa que já exista. */
  before?: string[];
  /** Comando que muda o contexto antes do CREATE (MySQL: `USE banco`). */
  context?: string;
  create: string;
  /** Partições (PostgreSQL: CREATE TABLE ... PARTITION OF): depois de todas as tabelas, antes dos índices. */
  partitions?: string[];
  /** Depois das partições: índices, chaves estrangeiras (ALTER TABLE), comentários. */
  after?: string[];
  /** Triggers (e o que os desabilita), depois dos índices. */
  triggers?: string[];
  /** Por último: dono, GRANT/DENY, políticas de segurança por linha. */
  permissions?: string[];
  /** O que o banco tem e este DDL não reproduz. */
  notes?: string[];
}

/** O que o DDL completo inclui além da estrutura (padrão: tudo). */
export interface DdlOptions {
  triggers?: boolean;
  permissions?: boolean;
}

/** Um índice (ou restrição de unicidade/chave primária que o banco implementa com índice). */
export interface IndexInfo {
  name: string;
  /** Colunas na ordem do índice (vazio num índice só de expressão: veja `definition`). */
  columns: string[];
  unique: boolean;
  primary: boolean;
  /** btree, hash, gin, CLUSTERED... */
  method?: string;
  /** Texto que o banco dá do índice (CREATE INDEX…, expressão, filtro). */
  definition?: string;
}

/** Uma função ou um procedimento que o banco tem, para o autocomplete e o Parameter Info. */
export interface RoutineInfo {
  name: string;
  schema?: string;
  kind: 'function' | 'procedure' | 'table';
  params: { name?: string; type?: string; mode?: 'in' | 'out' | 'inout'; optional?: boolean; variadic?: boolean; default?: string }[];
  returns?: string;
  /** O comentário guardado no banco, ou a descrição que ele traz da função. */
  doc?: string;
  example?: string;
  /** Vem com o banco (não foi criada por alguém). */
  builtin?: boolean;
  /** Pode ser chamada sem o esquema na frente. */
  visible?: boolean;
}

/** O que muda de um banco SQL para outro na hora de montar SELECT/UPDATE/INSERT/DELETE. */
export interface SqlDialect {
  quote(name: string): string;
  /** Nome qualificado de uma tabela a partir do caminho do driver. */
  table(path: string[]): string;
  /** Literal SQL de um valor, de acordo com o tipo da coluna (números como números, o resto como texto). */
  literal(value: JsonValue, type: string): string;
  /** SELECT com página: `orderBy` é uma lista pronta ("a ASC, b DESC") ou vazio; `where` é uma condição pronta ou vazio. */
  select(args: { from: string; where: string; orderBy: string; limit: number; offset: number }): string;
  begin: string;
  commit: string;
  rollback: string;
  insertDefaults(table: string): string;
}

export interface Driver {
  readonly kind: string;
  /** Particularidades do dialeto para dividir scripts em comandos (ver `splitStatements`). */
  readonly splitOptions?: SplitOptions;
  /** `false` quando a conexão caiu (servidor reiniciou, rede, suspensão): o gerenciador então reconecta sozinho. */
  isAlive?(): boolean;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** Versão do servidor ("8.0.37", "17.2"), para mostrar na linha da conexão. Só olha, não muda nada. */
  serverVersion?(): Promise<string | undefined>;
  /** Filhos de `parent`; sem `parent`, a raiz da conexão. Carregamento preguiçoso, um nível por vez. */
  children(parent?: NodeRef): Promise<TreeNode[]>;
  /**
   * A árvore em detalhe que a barra lateral mostra: pastas por tipo de objeto (Tabelas, Visualizações, Funções...) com contagens, e
   * tamanho/linhas nas tabelas. `children()` continua sendo a lista plana que o autocomplete e o diagrama usam; as tabelas e views
   * daqui têm o mesmo endereço que lá (e as colunas vêm de `children`). `scoped`: a sessão é a de um banco aberto por dentro de
   * uma conexão (PostgreSQL com todos os bancos), então a raiz é o conteúdo do banco.
   */
  browse?(parent?: NodeRef, context?: { scoped?: boolean }): Promise<TreeNode[]>;
  /** O texto SQL que cria o objeto (view, procedimento, função, trigger, sequência, tipo...), como o banco o guarda. */
  definition?(ref: NodeRef): Promise<string>;
  execute(text: string, options?: ExecuteOptions): Promise<QueryResult>;
  /** Interrompe a consulta em andamento, se o driver souber. */
  cancel?(): Promise<void>;
  /** Há uma transação aberta na sessão, segundo o servidor? Ausente: o driver não sabe dizer. */
  inTransaction?(): boolean;
  /**
   * Roda `read` (que usa este driver) dentro de uma transação só leitura: o banco recusa a escrita que tenha escapado da checagem de texto,
   * e no fim nada fica na sessão. Um pooler em modo transação (PgBouncer, Neon, Supabase) divide a sessão do servidor com outros clientes:
   * um `SET` deixado nela alcançaria a aplicação de outra pessoa. Com uma transação já aberta, só roda `read`: ela não é nossa para encerrar.
   */
  readOnlyTransaction?<T>(read: () => Promise<T>): Promise<T>;
  /** SQL (ou comando) que mostra as primeiras linhas de uma tabela/view/chave/coleção. Pode precisar consultar o servidor. */
  previewQuery?(ref: NodeRef, limit: number): string | Promise<string>;
  /** Dialeto SQL, para os bancos em que dá para ver/editar tabelas pela aba de dados. */
  readonly dialect?: SqlDialect;
  /** Colunas, chave primária e chaves estrangeiras de uma tabela/view (alimenta a aba de dados). */
  tableInfo?(ref: NodeRef): Promise<TableInfo>;
  /** DDL completo de uma tabela/view lido do banco: defaults, identity, checks, índices, chaves estrangeiras com ações. */
  ddl?(ref: NodeRef, options?: DdlOptions): Promise<TableDdl>;
  /** Dados editáveis que não são SQL (coleções do MongoDB, chaves do Redis): a aba de dados lê e grava por aqui. */
  readonly records?: RecordStore;
  /** Funções e procedimentos do banco da conexão, de todos os esquemas, com os parâmetros. */
  routines?(): Promise<RoutineInfo[]>;
  /** Índices de uma tabela (o painel do diagrama ER lê sob demanda, ao selecionar a tabela). */
  indexes?(ref: NodeRef): Promise<IndexInfo[]>;
  /** Diagrama ER do escopo `ref` (esquema/banco; sem `ref`, o que o driver considera a raiz): tabelas, colunas e relações de uma vez. */
  erd?(ref: NodeRef | undefined, options?: { maxTables?: number }): Promise<ErdModel>;
  /** Plano de execução de UM comando, em texto. `analyze` executa de verdade; quem não suporta recusa com mensagem clara. */
  explain?(statement: string, options: { analyze: boolean }): Promise<string>;
}

/** Campo do formulário de conexão. O assistente da UI é gerado a partir disto, então cada driver novo ganha o seu de graça. */
export interface FieldSpec {
  key: string;
  label: string;
  type: 'text' | 'password' | 'number' | 'choice' | 'file' | 'files';
  /** Campos não obrigatórios podem ficar em branco (e então não são gravados). */
  required?: boolean;
  /** `choice` apenas: opções da lista; `default` é o `value` pré-selecionado. */
  choices?: { value: string; label: string }[];
  default?: string;
  placeholder?: string;
  /** Vai para o cofre de segredos, não para a configuração. */
  secret?: boolean;
  /** Filtros do diálogo de arquivo: { 'Parquet': ['parquet'] }. */
  filters?: Record<string, string[]>;
  /** `file` apenas: permite escolher um arquivo que ainda não existe (criar banco novo). */
  allowNew?: boolean;
  /** Só vale (é perguntado e usado) quando outro campo já respondido tem este valor (ex.: os campos do SSH só com `ssh = true`). */
  when?: { key: string; equals: string };
}

export interface ConnectionConfig {
  id: string;
  name: string;
  /** Chave do DriverFactory. */
  kind: string;
  options: Record<string, string | string[]>;
  /** A pasta da árvore em que a conexão fica (id de `ConnectionFolder`); ausente = na raiz. */
  folder?: string;
  /**
   * Quais segredos a conexão tem guardados no cofre (`password`, `sshPassword`, `uri`...): só os nomes, nunca os valores. A
   * configuração viaja entre máquinas (Settings Sync) e o cofre não: é por aqui que a outra máquina sabe que falta a senha e a pede.
   */
  secretStorage?: string[];
}

/** Uma pasta da árvore de conexões (organização da pessoa; pode ter subpastas). */
export interface ConnectionFolder {
  id: string;
  name: string;
  /** A pasta de dentro da qual esta fica; ausente = na raiz. */
  parent?: string;
}

export type Secrets = Record<string, string>;

export interface DriverFactory {
  kind: string;
  label: string;
  /** Ícone (codicon) para o assistente. */
  icon?: string;
  /** Linguagem dos editores de consulta desta conexão ("sql" se omitido; "javascript" no Mongo, "dbaser-redis" no Redis). */
  language?: string;
  /** Tabelas/views deste tipo de conexão abrem na aba de dados (editável, com filtro/ordem/páginas e navegação por FK). */
  dataTab?: boolean;
  /**
   * Oferece o diagrama ER: `root` na própria conexão (SQLite), `nodes` nos nós banco/esquema (PostgreSQL, MySQL, SQL Server),
   * `both` nos dois (DuckDB).
   */
  erd?: 'root' | 'nodes' | 'both';
  fields: FieldSpec[];
  create(config: ConnectionConfig, secrets: Secrets): Driver;
  /**
   * O comando (UM só, já separado por `splitStatements`) apenas lê? Checagem do texto, conservadora: na dúvida, `false`. O servidor
   * MCP executa sem perguntar só o que passa aqui; o resto pede confirmação. Ausente: nada passa (tudo pede confirmação).
   */
  isReadOnly?(statement: string): boolean;
  /**
   * Comandos do próprio banco que põem a sessão em modo só leitura e a tiram dele. O servidor MCP liga antes de cada leitura (se
   * a checagem de texto deixar passar algo que escreve, o banco recusa) e desliga só para uma escrita que a pessoa confirmou.
   * O banco que tem transação só leitura usa `Driver.readOnlyTransaction`, que não deixa nada na sessão.
   */
  readOnlySession?: { on: string; off: string };
  /** O banco não abre outra sessão no mesmo processo (arquivo do DuckDB): quem pediria uma sessão paralela usa a principal. */
  singleSession?: boolean;
}
