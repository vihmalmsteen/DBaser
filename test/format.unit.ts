// O formatador de SQL: como fica cada tipo de comando, e o que ele nunca faz (mudar o comando, mexer em nomes, falhar).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatSql, formatted, guessKind, onlyReformatted, pieces, type FormatOptions } from '../src/core/format';
import { atomsOf, sameSql } from '../src/core/format/atoms';
import { ANY_KIND, docsFor } from '../src/core/sqlReference';

const options = (o: Partial<FormatOptions> = {}): FormatOptions => ({ kind: ANY_KIND, keywordCase: 'upper', functionCase: 'preserve', lineWidth: 80, indent: '  ', tabSize: 2, eol: '\n', ...o });
const text = (...lines: string[]): string => lines.join('\n');
/** Formata e confere que formatar de novo não muda nada. */
const format = (sql: string, o: Partial<FormatOptions> = {}): string => {
  const once = formatted(sql, options(o));
  assert.equal(formatted(once, options(o)), once, 'formatar duas vezes dá o mesmo');
  return once;
};

describe('consultas', () => {
  it('uma cláusula por linha; o que cabe na largura fica em uma linha', () => {
    assert.equal(
      format("select id,name from orders o left join customers c on c.id=o.customer_id and c.active=1 where total>100 and (city='Recife' or city='Natal') group by 1,2 order by total desc limit 10 offset 5"),
      text(
        'SELECT id, name',
        'FROM orders o',
        'LEFT JOIN customers c ON c.id = o.customer_id AND c.active = 1',
        "WHERE total > 100 AND (city = 'Recife' OR city = 'Natal')",
        'GROUP BY 1, 2',
        'ORDER BY total DESC',
        'LIMIT 10 OFFSET 5',
      ),
    );
  });

  it('o que não cabe é quebrado em um item (ou uma condição) por linha', () => {
    assert.equal(
      format("select customer_name, customer_email, customer_phone from customers where created_at between '2024-01-01' and '2024-12-31' and status='active' and country='BR'", { lineWidth: 50 }),
      text(
        'SELECT',
        '  customer_name,',
        '  customer_email,',
        '  customer_phone',
        'FROM customers',
        "WHERE created_at BETWEEN '2024-01-01' AND '2024-12-31'",
        "  AND status = 'active'",
        "  AND country = 'BR'",
      ),
    );
  });

  it('WITH, UNION, subconsultas, CASE e janelas', () => {
    assert.equal(
      format("with a as (select 1 as x union all select 2) select case when x=1 then 'um' when x=2 then 'dois' else 'outro' end as nome, (select max(id) from orders where orders.x=a.x) as m, row_number() over(partition by x order by x desc) from a"),
      text(
        'WITH a AS (',
        '  SELECT 1 AS x',
        '  UNION ALL',
        '  SELECT 2',
        ')',
        'SELECT',
        '  CASE',
        "    WHEN x = 1 THEN 'um'",
        "    WHEN x = 2 THEN 'dois'",
        "    ELSE 'outro'",
        '  END AS nome,',
        '  (SELECT max(id) FROM orders WHERE orders.x = a.x) AS m,',
        '  row_number() OVER (PARTITION BY x ORDER BY x DESC)',
        'FROM a',
      ),
    );
    assert.equal(format('(select 1) union (select 2)'), '(SELECT 1)\nUNION\n(SELECT 2)');
  });

  it('uma janela que não cabe na linha: uma cláusula por linha, e a moldura (ROWS BETWEEN) na dela', () => {
    const sql = 'select id, avg(total) over (partition by city order by id rows between 2 preceding and current row) as media from orders';
    const window = ['    PARTITION BY city', '    ORDER BY id', '    ROWS BETWEEN 2 PRECEDING AND CURRENT ROW', '  ) AS media'];
    assert.equal(format(sql, { lineWidth: 60 }), text('SELECT', '  id,', '  avg(total) OVER (', ...window, 'FROM orders'));
    assert.equal(format('select rank() over (order by total desc) from t', { lineWidth: 30 }), text('SELECT', '  rank() OVER (', '    ORDER BY total DESC', '  )', 'FROM t'));
    // `rows` e `range` também são nomes de coluna
    assert.equal(format('select rows, range from t order by rows, range'), text('SELECT rows, range', 'FROM t', 'ORDER BY rows, range'));
  });

  it('INSERT, UPDATE, DELETE e MERGE', () => {
    assert.equal(format("insert into t(id,name) values(1,'a'),(2,'b') on conflict(id) do update set name=excluded.name returning id"), text('INSERT INTO t (id, name)', 'VALUES', "  (1, 'a'),", "  (2, 'b')", 'ON CONFLICT (id) DO UPDATE SET name = excluded.name', 'RETURNING id'));
    assert.equal(format('update t set a=1,b=-2 where id=1'), 'UPDATE t\nSET a = 1, b = -2\nWHERE id = 1');
    assert.equal(format('delete from t where id=1'), 'DELETE FROM t\nWHERE id = 1');
    assert.equal(
      format('merge into t using s on t.id=s.id when matched and s.x=1 then update set a=s.a when not matched then insert(id,a) values(s.id,s.a);'),
      text('MERGE INTO t', 'USING s ON t.id = s.id', 'WHEN MATCHED AND s.x = 1 THEN', '  UPDATE SET a = s.a', 'WHEN NOT MATCHED THEN', '  INSERT (id, a) VALUES (s.id, s.a);'),
    );
  });
});

describe('definições e rotinas', () => {
  it('CREATE TABLE com uma coluna por linha; view, índice e ALTER TABLE', () => {
    assert.equal(
      format("create table if not exists items(id serial primary key, name varchar(80) not null default 'x', type text, constraint fk foreign key(id) references t(id) on delete cascade)", { kind: 'postgres' }),
      text('CREATE TABLE IF NOT EXISTS items (', '  id SERIAL PRIMARY KEY,', "  name VARCHAR(80) NOT NULL DEFAULT 'x',", '  type TEXT,', '  CONSTRAINT fk FOREIGN KEY (id) REFERENCES t (id) ON DELETE CASCADE', ')'),
    );
    assert.equal(format('create or replace view v as select comment, type from t'), 'CREATE OR REPLACE VIEW v AS\nSELECT comment, type\nFROM t');
    assert.equal(format('alter table t add column x int'), 'ALTER TABLE t ADD COLUMN x INT');
  });

  it('MySQL: procedimento com blocos, e o DELIMITER fica como está', () => {
    assert.equal(
      format('DELIMITER $$\ncreate procedure p(in a int) begin declare x int default 0; if a>0 then select 1; else select 2; end if; while x<3 do set x=x+1; end while; end$$\nDELIMITER ;', { kind: 'mysql' }),
      text('DELIMITER $$', 'CREATE PROCEDURE p(IN a INT)', 'BEGIN', '  DECLARE x INT DEFAULT 0;', '  IF a > 0 THEN', '    SELECT 1;', '  ELSE', '    SELECT 2;', '  END IF;', '  WHILE x < 3 DO', '    SET x = x + 1;', '  END WHILE;', 'END$$', 'DELIMITER ;'),
    );
  });

  it('SQL Server: comandos sem `;`, IF sem THEN, TRY/CATCH e GO', () => {
    assert.equal(
      format("create or alter procedure dbo.p @a int, @b varchar(max)='x' as begin set nocount on if exists(select 1 from t where id=@a) begin update t set b=@b where id=@a end else insert into t(id,b) values(@a,@b) begin try select 1/0 end try begin catch throw end catch end\nGO\nselect top 10 [my col], name as type from [dbo].[t] with(nolock)", { kind: 'mssql' }),
      text(
        "CREATE OR ALTER PROCEDURE dbo.p @a INT, @b VARCHAR(MAX) = 'x'", 'AS', 'BEGIN', '  SET NOCOUNT ON', '  IF EXISTS (SELECT 1 FROM t WHERE id = @a)', '  BEGIN', '    UPDATE t', '    SET b = @b', '    WHERE id = @a', '  END', '  ELSE',
        '    INSERT INTO t (id, b)', '    VALUES (@a, @b)', '  BEGIN TRY', '    SELECT 1 / 0', '  END TRY', '  BEGIN CATCH', '    THROW', '  END CATCH', 'END', 'GO', 'SELECT TOP 10 [my col], name AS type', 'FROM [dbo].[t] WITH (nolock)',
      ),
    );
  });

  it('PostgreSQL: o corpo entre $$ é formatado quando é SQL, e só então', () => {
    assert.equal(
      format('create function f(a int) returns int language plpgsql as $$ declare x int; begin for r in select * from t loop perform g(r.id); end loop; return 0; exception when others then return 1; end $$', { kind: 'postgres' }),
      text('CREATE FUNCTION f(a INT) RETURNS INT LANGUAGE plpgsql AS $$', 'DECLARE', '  x INT;', 'BEGIN', '  FOR r IN SELECT * FROM t LOOP', '    PERFORM g(r.id);', '  END LOOP;', '  RETURN 0;', 'EXCEPTION', '  WHEN others THEN', '    RETURN 1;', 'END', '$$'),
    );
    const python = 'create function g() returns int language plpython3u as $$\nif x:\n    return  1\n$$';
    assert.ok(format(python, { kind: 'postgres' }).endsWith('$$\nif x:\n    return  1\n$$'));
  });

  it('gatilho do SQLite', () => {
    assert.equal(
      format('create trigger t after insert on orders begin update orders set city=upper(new.city) where id=new.id; insert into log values(1); end', { kind: 'sqlite' }),
      text('CREATE TRIGGER t AFTER INSERT ON orders', 'BEGIN', '  UPDATE orders', '  SET city = upper(new.city)', '  WHERE id = new.id;', '  INSERT INTO log', '  VALUES (1);', 'END'),
    );
  });
});

describe('o que é da pessoa fica', () => {
  it('nomes de tabelas, colunas e apelidos não mudam de caixa, nem os que são iguais a palavras-chave', () => {
    assert.equal(format('select Id, name, type, date, value as Total, u.user from Users u where Status=1 order by Date'), 'SELECT Id, name, type, date, value AS Total, u.user\nFROM Users u\nWHERE Status = 1\nORDER BY Date');
    assert.equal(format('update t set names=1, role=2'), 'UPDATE t\nSET names = 1, role = 2');
    assert.equal(format('select first, last, key, offset from t'), 'SELECT first, last, key, offset\nFROM t');
  });

  it('comentários ficam junto do que comentam', () => {
    assert.equal(
      format("select a, -- primeiro\n b -- segundo\n , c\n -- , d\nfrom t -- tabela\n-- filtro\nwhere x=1 -- um\n  -- and z=3\nand y=2; -- fim"),
      text('SELECT', '  a, -- primeiro', '  b, -- segundo', '  c', '  -- , d', 'FROM t -- tabela', '-- filtro', 'WHERE x = 1 -- um', '  -- and z=3', '  AND y = 2; -- fim'),
    );
    assert.equal(format('/* título */\nselect /*+ dica */ a from t'), '/* título */\nSELECT /*+ dica */ a\nFROM t');
    assert.equal(format("# it's\nselect 1", { kind: 'mysql' }), "# it's\nSELECT 1");
  });

  it('linhas em branco entre comandos: até uma; e uma nova entre os que estavam na mesma linha', () => {
    assert.equal(format('select 1;\nselect 2;\n\n\n\nselect 3;'), 'SELECT 1;\nSELECT 2;\n\nSELECT 3;');
    assert.equal(format('select a from t;select b from u;'), 'SELECT a\nFROM t;\n\nSELECT b\nFROM u;');
    // sem o ; também
    assert.equal(format('select a from t\n\nselect b from u'), 'SELECT a\nFROM t\n\nSELECT b\nFROM u');
  });

  it('textos, nomes entre aspas, variáveis e operadores saem inteiros', () => {
    const sql = `select 'it''s  ok', "A  b", data->>'x', data -> 'y', x::int, a@>b, a<-1, - 1, :id, $1, 'a'\n'b' from t`;
    assert.equal(format(sql, { kind: 'postgres', lineWidth: 200 }), `SELECT\n  'it''s  ok',\n  "A  b",\n  data->>'x',\n  data -> 'y',\n  x::INT,\n  a @> b,\n  a < -1,\n  -1,\n  :id,\n  $1,\n  'a'\n  'b'\nFROM t`);
    assert.equal(format("select e'a\\'  b', 1 - -1", { kind: 'postgres' }), "SELECT e'a\\'  b', 1 - -1");
    assert.equal(format(`select "a\\"  b", @x:=1, 'root'@'%'`, { kind: 'mysql' }), `SELECT "a\\"  b", @x := 1, 'root'@'%'`);
  });
});

describe('opções', () => {
  it('caixa das palavras e das funções, largura e recuo', () => {
    assert.equal(format('SELECT Count(*), my_fn(1) FROM t', { keywordCase: 'lower', functionCase: 'upper' }), 'select COUNT(*), my_fn(1)\nfrom t');
    assert.equal(format('Select a From t', { keywordCase: 'preserve' }), 'Select a\nFrom t');
    assert.equal(format('select aaaaaaaaaa, bbbbbbbbbb from t', { lineWidth: 20, indent: '\t', tabSize: 4 }), 'SELECT\n\taaaaaaaaaa,\n\tbbbbbbbbbb\nFROM t');
  });

  it('CRLF: as quebras novas são as do arquivo', () => {
    assert.equal(formatted('select a\r\nfrom t\r\n', options({ eol: '\r\n' })), 'SELECT a\r\nFROM t\r\n');
  });

  it('uma seleção formata os comandos que ela toca, inteiros; os outros não mudam', () => {
    const sql = 'select  1;\nselect  a  from t;\nselect  3;';
    const at = sql.indexOf('from');
    const [change, ...rest] = formatSql(sql, options(), { start: at, end: at + 2 });
    assert.deepEqual(rest, []);
    assert.equal(sql.slice(0, change!.start) + change!.text + sql.slice(change!.end), 'select  1;\nSELECT a\nFROM t;\nselect  3;');
  });

  it('nada a mudar: nenhuma edição', () => {
    assert.deepEqual(formatSql('SELECT 1;\n', options()), []);
    assert.deepEqual(formatSql('', options()), []);
    assert.deepEqual(formatSql('  \n', options()), []);
  });
});

describe('garantias', () => {
  it('um texto que não fecha: o comando dele fica como está, e os de antes são formatados', () => {
    assert.equal(formatted("select  1;\nselect  'abc  from t", options()), "SELECT 1;\nselect  'abc  from t");
  });

  it('sem conexão, o banco é deduzido do texto', () => {
    assert.equal(guessKind('DELIMITER //\nselect 1//'), 'mysql');
    assert.equal(guessKind('select `a` from t'), 'mysql');
    assert.equal(guessKind('select 1\nGO\n'), 'mssql');
    assert.equal(guessKind('declare @x int = 1'), 'mssql');
    assert.equal(guessKind('select [Nome] from [t]'), 'mssql');
    assert.equal(guessKind("select a::int, b[1], '{}' @> x"), 'postgres');
  });

  it('o conferidor percebe qualquer mudança que não seja de espaço ou de caixa', () => {
    const o = {};
    assert.ok(sameSql('select a, -- x\n b', 'SELECT a, b -- x', o));
    assert.ok(!sameSql('select a b', 'select ab', o));
    assert.ok(!sameSql("select 'a  b'", "select 'a b'", o));
    assert.ok(!sameSql('select "A"', 'select "a"', o));
    assert.ok(!sameSql('select a @- b', 'select a @ - b', o));
    assert.ok(!sameSql('select 1 -- x', 'select 1', o));
  });

  it('reticências de um rascunho ficam separadas; os dois pontos de banco..tabela, juntos', () => {
    assert.equal(format('select ... from t where ... order by 1'), 'SELECT ...\nFROM t\nWHERE ...\nORDER BY 1');
    assert.equal(format('select * from db..t', { kind: 'mssql' }), 'SELECT *\nFROM db..t');
  });

  it('formatar não conta como mudar o SQL; trocar um nome, um valor ou um comentário conta', () => {
    const sql = "select a, -- x\n sum(b) as Total from t where c='x  y'";
    for (const o of [options({ lineWidth: 20 }), options({ keywordCase: 'lower', functionCase: 'upper' })]) assert.ok(onlyReformatted(sql, formatted(sql, o), 'postgres'));
    assert.ok(onlyReformatted(sql, `\n${sql}\n`, 'postgres'));
    for (const other of [sql.replace('Total', 'total'), sql.replace('x  y', 'x y'), sql.replace("'x  y'", "'x  z'"), sql.replace('-- x', '-- y'), `${sql} limit 1`, sql.replace('a,', 'd,')]) {
      assert.ok(!onlyReformatted(sql, other, 'postgres'), other);
    }
  });

  /** Todos os exemplos e sintaxes da referência, em cada banco. */
  const corpus = ['postgres', 'mysql', 'mssql', 'sqlite', 'duckdb', 'databricks', ANY_KIND].flatMap((kind) => (['keywords', 'functions'] as const).flatMap((what) => docsFor(what, kind).flatMap((d) => [d.example, d.code].filter((s): s is string => !!s).map((sql) => ({ kind, name: d.name, sql })))));

  it('todos os exemplos da referência: o mesmo comando, e formatar de novo não muda nada', () => {
    const problems: string[] = [];
    for (const { kind, name, sql } of corpus) {
      for (const lineWidth of [80, 20]) {
        const o = options({ kind, lineWidth });
        if (pieces(sql, o).some((p) => p.kept)) problems.push(`${kind} ${name}: mudaria o comando`);
        const once = formatted(sql, o);
        if (formatted(once, o) !== once) problems.push(`${kind} ${name}: formatar duas vezes dá diferente`);
      }
    }
    assert.deepEqual(problems, []);
  });

  it('pedaços de SQL sem sentido não fazem o formatador falhar nem mudar o texto', () => {
    // sequência fixa: o mesmo teste em toda execução
    let seed = 20261224;
    const random = (n: number): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    const noise = ['(', ')', 'END', 'CASE', 'BEGIN', ';', '-- x\n', '/* y */', '[', ']', 'AS', ',', '.', '@', ':', '-', 'IF', 'THEN', 'ELSE', 'SELECT', "'"];
    for (let i = 0; i < 4000; i++) {
      const { kind, sql } = corpus[random(corpus.length)]!;
      const parts = atomsOf(sql, {}).map((a) => a.text);
      parts.splice(random(parts.length + 1), random(3), noise[random(noise.length)]!);
      const broken = parts.slice(random(4)).join([' ', '\n', '  '][random(3)]);
      const o = options({ kind: kind === ANY_KIND ? 'postgres' : kind });
      let out = broken;
      assert.doesNotThrow(() => (out = formatted(broken, o)), broken);
      const plain = (s: string): string => s.replace(/\s+/g, '').toLowerCase();
      // um comentário pode ter passado para o fim da linha: a ordem muda, os caracteres não
      assert.equal([...plain(out)].sort().join(''), [...plain(broken)].sort().join(''), broken);
    }
  });

  it('um arquivo grande é formatado em pouco tempo', () => {
    const rows = Array.from({ length: 5000 }, (_, i) => `(${i},'nome ${i}',null)`).join(',');
    const started = Date.now();
    assert.match(formatted(`insert into t(a,b,c) values ${rows};`, options()), /\n {2}\(4999, 'nome 4999', NULL\);$/);
    assert.ok(Date.now() - started < 5000);
  });
});
