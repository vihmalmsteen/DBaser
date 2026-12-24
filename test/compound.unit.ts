// Divisor de comandos com corpo composto (triggers e rotinas com BEGIN … END): o `;` do corpo não termina o comando.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { splitStatements, statementAt } from '../src/core/sql';

const compound = { compoundBlocks: true };
const texts = (sql: string, o: object = compound) => splitStatements(sql, o).map((s) => s.text);

describe('corpo composto (CREATE TRIGGER/PROCEDURE/FUNCTION/EVENT)', () => {
  it('MySQL: trigger com vários comandos dentro do BEGIN … END é um comando só; o seguinte sai à parte', () => {
    const trigger = "CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1; SET NEW.b = 'x;y'; END";
    assert.deepEqual(texts(`${trigger}; SELECT 1; SELECT 2`), [trigger, 'SELECT 1', 'SELECT 2']);
    // sem a opção, o comportamento antigo: corta em todo `;`
    assert.equal(texts(`${trigger}; SELECT 1`, {}).length, 4);
  });

  it('IF/WHILE/LOOP/REPEAT … END IF/WHILE/LOOP/REPEAT não fecham o BEGIN; CASE (expressão e comando) também não', () => {
    const body = `CREATE PROCEDURE p()
BEGIN
  DECLARE i INT DEFAULT 0;
  WHILE i < 3 DO SET i = i + 1; END WHILE;
  IF i = 3 THEN SET i = 0; ELSE SET i = 1; END IF;
  loop1: LOOP SET i = i + 1; LEAVE loop1; END LOOP loop1;
  REPEAT SET i = i - 1; UNTIL i <= 0 END REPEAT;
  SET i = CASE WHEN i > 0 THEN 1 ELSE 2 END;
  CASE WHEN i = 1 THEN SET i = 5; ELSE SET i = 6; END CASE;
  BEGIN SET i = 9; END;
END`;
    assert.deepEqual(texts(`${body}; SELECT 1`), [body, 'SELECT 1']);
  });

  it('SQLite: CASE … END dentro do trigger e vários comandos no corpo', () => {
    const trigger = "CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE t SET a = CASE WHEN new.b > 0 THEN 1 ELSE 2 END WHERE id = new.id; INSERT INTO log VALUES (new.id); END";
    assert.deepEqual(texts(`CREATE TABLE t(id, a, b); ${trigger}; CREATE INDEX i ON t(a)`), ['CREATE TABLE t(id, a, b)', trigger, 'CREATE INDEX i ON t(a)']);
  });

  it('SQL Server: TRY/CATCH, BEGIN TRANSACTION dentro do corpo, e GO separando lotes (e reiniciando o estado)', () => {
    const t = `CREATE TRIGGER dbo.tr ON dbo.t AFTER INSERT AS
BEGIN
  SET NOCOUNT ON;
  BEGIN TRY
    BEGIN TRANSACTION;
    UPDATE dbo.t SET a = 1;
    COMMIT;
  END TRY
  BEGIN CATCH
    ROLLBACK;
  END CATCH
END`;
    const out = texts(`${t}\nGO\nSELECT 1;\nSELECT 2\nGO\nCREATE VIEW dbo.v AS SELECT 1`, { goSeparator: true, compoundBlocks: true });
    assert.deepEqual(out, [t, 'SELECT 1', 'SELECT 2', 'CREATE VIEW dbo.v AS SELECT 1']);
    // um corpo mal fechado no meio de um lote não contamina o lote seguinte
    const broken = texts('CREATE TRIGGER x ON y AFTER INSERT AS BEGIN SELECT 1;\nGO\nSELECT 2; SELECT 3', { goSeparator: true, compoundBlocks: true });
    assert.deepEqual(broken.slice(1), ['SELECT 2', 'SELECT 3']);
  });

  it('só comandos que criam rotina/trigger têm corpo composto: BEGIN/COMMIT de transação continuam separando', () => {
    assert.deepEqual(texts('BEGIN; INSERT INTO t VALUES (1); COMMIT; SELECT 1'), ['BEGIN', 'INSERT INTO t VALUES (1)', 'COMMIT', 'SELECT 1']);
    assert.deepEqual(texts("CREATE TABLE t(begin_at date, \"end\" int); INSERT INTO t VALUES ('begin; end')"), ['CREATE TABLE t(begin_at date, "end" int)', "INSERT INTO t VALUES ('begin; end')"]);
  });

  it('BEGIN/END em string, comentário ou nome maior (begin_at, endpoint) não contam', () => {
    const t = "CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW BEGIN -- end; begin\n SET NEW.endpoint = 'END;'; /* BEGIN; */ SET NEW.begin_at = now(); END";
    assert.deepEqual(texts(`${t}; SELECT 1`), [t, 'SELECT 1']);
  });

  it('statementAt acha o trigger inteiro com o cursor em qualquer linha do corpo', () => {
    const sql = "SELECT 1;\nCREATE TRIGGER tr AFTER INSERT ON t BEGIN\n  UPDATE t SET a = 1;\n  UPDATE t SET b = 2;\nEND;\nSELECT 2";
    const stmts = splitStatements(sql, compound);
    assert.equal(stmts.length, 3);
    assert.ok(statementAt(stmts, sql.indexOf('SET b = 2'))!.text.startsWith('CREATE TRIGGER'));
  });

  it('aspas escapadas com barra e comentários com # não confundem a divisão (MySQL)', () => {
    const mysql = { backslashEscapes: true, hashComments: true, compoundBlocks: true };
    assert.deepEqual(texts(`SELECT "a\\"; b"; SELECT 'c\\'; d'; SELECT 1`, mysql), [`SELECT "a\\"; b"`, `SELECT 'c\\'; d'`, 'SELECT 1']);
    assert.deepEqual(texts("SELECT 1; # it's; one\nSELECT 2 # fim; 'x\n;# só comentário", mysql), ['SELECT 1', "# it's; one\nSELECT 2 # fim; 'x"]);
    assert.deepEqual(texts('SELECT `a\\`; SELECT 2', mysql), ['SELECT `a\\`', 'SELECT 2']); // na crase a barra é um caractere comum
    assert.deepEqual(texts('SELECT 1; /* # -- ; */', mysql), ['SELECT 1']);
    // sem a opção, `#` continua sendo um caractere comum (tabela temporária do SQL Server, operador do PostgreSQL)
    assert.deepEqual(texts('SELECT * FROM #t; SELECT 5 # 3', {}), ['SELECT * FROM #t', 'SELECT 5 # 3']);
  });

  it("PostgreSQL e DuckDB: só E'...' aceita \\' dentro do texto", () => {
    const pg = { escapeStrings: true };
    assert.deepEqual(texts(`SELECT E'a\\'; b'; SELECT 1`, pg), [`SELECT E'a\\'; b'`, 'SELECT 1']);
    assert.deepEqual(texts(`SELECT 'c:\\'; SELECT e'\\\\'; SELECT 2`, pg), [`SELECT 'c:\\'`, `SELECT e'\\\\'`, 'SELECT 2']);
    assert.deepEqual(texts(`SELECT DATE'2026-01-01\\'; SELECT 2`, pg), [`SELECT DATE'2026-01-01\\'`, 'SELECT 2']); // o E é o fim de outra palavra
  });

  it('PostgreSQL (aspas de dólar) e MySQL antigo (sem a opção) não mudam', () => {
    assert.deepEqual(texts('CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql; SELECT 1', {}), ['CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql', 'SELECT 1']);
  });
});
