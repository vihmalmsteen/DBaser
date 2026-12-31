// O processo Python das células de notebook (python/dbaser_kernel.py) com o Python desta máquina. Sem Python, pula.
// DBASER_TEST_PYTHON=<executável> escolhe o interpretador (ex.: um venv com pandas + pyarrow, para testar o caminho em Parquet).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { envName, launcherPaths, listPythons, probePython, samePython, venvsIn } from '../src/core/pythonEnvs';
import { findPython, PythonKernel, type CellHandlers, type PyName, type TablePayload } from '../src/core/pythonKernel';

const script = resolve(__dirname, '..', 'python', 'dbaser_kernel.py');
const candidates = process.env.DBASER_TEST_PYTHON ? [[process.env.DBASER_TEST_PYTHON]] : process.platform === 'win32' ? [['py', '-3'], ['python']] : [['python3'], ['python']];

interface Captured {
  stdout: string;
  stderr: string;
  displays: Record<string, string>[];
  rpcs: [string, Record<string, unknown>][];
}

function handlers(rpc: CellHandlers['rpc'] = async () => null): { h: CellHandlers; got: Captured } {
  const got: Captured = { stdout: '', stderr: '', displays: [], rpcs: [] };
  return {
    got,
    h: {
      stream: (name, text) => void (got[name] += text),
      display: (data) => void got.displays.push(data),
      rpc: async (method, params) => {
        got.rpcs.push([method, params]);
        return rpc(method, params);
      },
    },
  };
}

const VENDAS: TablePayload = {
  format: 'json',
  columns: [
    { name: 'id', type: 'BIGINT', family: 'int' },
    { name: 'valor', type: 'DECIMAL(10,2)', family: 'decimal' },
    { name: 'cliente', type: 'VARCHAR', family: 'text' },
  ],
  rows: [['9007199254740993', '10.50', 'Ana'], ['2', '3.25', null]],
};

describe('Python das células (dbaser_kernel.py)', async () => {
  let python: { command: string[]; version: string } | undefined;
  try {
    python = await findPython(candidates);
  } catch {
    python = undefined;
  }
  const skip = python ? false : 'sem Python nesta máquina';
  let kernel: PythonKernel;
  const tmp = mkdtempSync(join(tmpdir(), 'dbaser-py-'));
  let seq = 0;
  const run = (code: string, h: CellHandlers, nodes: Record<string, number> = {}) => kernel.execute({ code, name: `c${++seq}`, nodes }, h);

  before(async () => {
    if (!python) return;
    kernel = await PythonKernel.start({ command: python.command, script, cwd: tmp, tmpDir: tmp });
  });
  after(async () => {
    await kernel?.kill();
    // no Windows a pasta fica presa um instante depois do processo sair (mais com pandas/pyarrow carregados): limpar é cortesia, não teste
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 });
    } catch (e) {
      console.log(`  (pasta temporária ficou para trás: ${tmp} — ${e instanceof Error ? e.message : e})`);
    }
  });

  it('apresenta-se com a versão e o que tem instalado', { skip }, () => {
    assert.match(kernel.info.python, /^3\.\d+/);
    assert.equal(typeof kernel.info.pandas, 'boolean');
  });

  it('print vira stdout; a última expressão é exibida; as variáveis ficam para a próxima célula', { skip }, async () => {
    const { h, got } = handlers();
    const r = await run('x = 40\nprint("olá", x)\nx + 2', h);
    assert.equal(r.ok, true);
    assert.equal(got.stdout, 'olá 40\n');
    assert.equal(got.displays[0]!['text/plain'], '42');
    const again = handlers();
    assert.equal((await run('print(x * 2)', again.h)).ok, true);
    assert.equal(again.got.stdout, '80\n');
  });

  it('`;` no fim esconde o valor; None não é exibido', { skip }, async () => {
    const a = handlers();
    await run('1 + 1;', a.h);
    assert.equal(a.got.displays.length, 0);
    const b = handlers();
    await run('None', b.h);
    assert.equal(b.got.displays.length, 0);
  });

  it('erro: nome, mensagem e traceback com a linha da célula (sem as linhas do próprio kernel)', { skip }, async () => {
    const { h } = handlers();
    const r = await kernel.execute({ code: 'a = 1\nb = a / 0', name: 'divisao', nodes: {} }, h);
    assert.equal(r.ok, false);
    assert.equal(r.error!.name, 'ZeroDivisionError');
    assert.match(r.error!.traceback, /File "<divisao>", line 2/);
    assert.match(r.error!.traceback, /b = a \/ 0/);
    assert.ok(!r.error!.traceback.includes('dbaser_kernel.py'), r.error!.traceback);
    const syntax = await run('def (', handlers().h);
    assert.equal(syntax.error!.name, 'SyntaxError');
    const quit = await run('import sys; sys.exit(3)', handlers().h);
    assert.equal(quit.ok, false, 'sys.exit não derruba o processo');
    assert.equal(quit.error!.name, 'SystemExit');
    assert.equal((await run('print("vivo")', handlers().h)).ok, true);
  });

  it('o que código nativo escreve direto no descritor 1 não corrompe o protocolo; input() é recusado', { skip }, async () => {
    const { h, got } = handlers();
    const r = await run('import os\nos.write(1, b"nativo\\n")\nprint("depois")', h);
    assert.equal(r.ok, true);
    assert.equal(got.stdout, 'depois\n');
    await new Promise((res) => setTimeout(res, 200));
    const i = await run('input("nome? ")', handlers().h);
    assert.equal(i.ok, false);
    assert.match(i.error!.message, /input\(\) is not supported/);
  });

  it('nó citado vira variável (pedido `table` à extensão); só é pedido de novo quando a versão do nó muda', { skip }, async () => {
    const answer = async (method: string) => (method === 'table' ? VENDAS : null);
    const first = handlers(answer);
    const r = await run('total = len(vendas)\ntotal', first.h, { vendas: 1 });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.deepEqual(first.got.rpcs, [['table', { name: 'vendas' }]]);
    assert.equal(first.got.displays[0]!['text/plain'], '2');
    const same = handlers(answer);
    await run('len(vendas)', same.h, { vendas: 1 });
    assert.equal(same.got.rpcs.length, 0, 'mesma versão: usa a variável que já está lá');
    const newer = handlers(answer);
    await run('len(vendas)', newer.h, { vendas: 2 });
    assert.equal(newer.got.rpcs.length, 1);
    // nó que a célula não cita não é pedido
    const other = handlers(answer);
    await run('1', other.h, { vendas: 3, clientes: 1 });
    assert.equal(other.got.rpcs.length, 0);
  });

  it('inteiro de 64 bits e decimal chegam sem perder precisão', { skip }, async () => {
    const { h, got } = handlers(async () => VENDAS);
    const code = kernel.info.pandas
      ? 'df = dbaser.table("vendas")\nprint(int(df["id"][0]), df["id"].dtype, df["valor"].sum())'
      : 'tb = dbaser.table("vendas")\nprint(tb["id"][0], type(tb["id"][0]).__name__, sum(tb["valor"]))';
    const r = await run(code, h);
    assert.equal(r.ok, true, JSON.stringify(r.error));
    if (kernel.info.pandas) assert.match(got.stdout, /^9007199254740993 Int64 13\.75\n$/);
    else assert.equal(got.stdout, '9007199254740993 int 13.75\n');
  });

  it('a última expressão tabular: amostra para mostrar (tipos inferidos; NaN vira NULL) e vira o nó, numa variável com o nome dele', { skip }, async () => {
    const { h } = handlers();
    const code = kernel.info.pandas
      ? 'import pandas as pd\npd.DataFrame({"n": [1, 2, 3], "x": [1.5, float("nan"), 2.0], "s": ["a", None, "c"]})'
      : '[{"n": 1, "x": 1.5, "s": "a"}, {"n": 2, "x": None, "s": None}, {"n": 3, "x": 2.0, "s": "c"}]';
    const r = await kernel.execute({ code, name: 'df_9', auto: true, preview: 2, nodes: {} }, h);
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.ok(r.preview);
    assert.equal(r.previewTotal, 3);
    if (r.preview.format === 'json') {
      assert.deepEqual(r.preview.columns.map((c) => [c.name, c.type]), [['n', 'BIGINT'], ['x', 'DOUBLE'], ['s', 'VARCHAR']]);
      assert.deepEqual(r.preview.rows, [[1, 1.5, 'a'], [2, null, null]], 'só a amostra pedida');
    } else {
      assert.ok(kernel.info.pyarrow);
      assert.match(r.preview.path, /\.parquet$/);
    }
    assert.deepEqual([r.node?.name, r.node?.adopted, r.node?.rows], ['df_9', false, 3]);
    const again = handlers();
    await run('print(len(df_9))', again.h);
    assert.equal(again.got.stdout, '3\n', 'a outra célula usa o nó pelo nome, sem cópia');
  });

  it('nó sem renderizar: a variável com o nome do nó; vários objetos listados; nome automático adota o objeto único', { skip }, async () => {
    const lista = (n: number) => `[${Array.from({ length: n }, (_, i) => `{"id": ${i + 1}}`).join(', ')}]`;
    const named = await kernel.execute({ code: `clientes = ${lista(4)}\npedidos = ${lista(2)}\nx = 1`, name: 'clientes', nodes: {} }, handlers().h);
    assert.equal(named.ok, true, JSON.stringify(named.error));
    assert.deepEqual(named.objects!.map((o) => [o.name, o.rows]).sort(), [['clientes', 4], ['pedidos', 2]]);
    assert.deepEqual([named.node?.name, named.node?.adopted], ['clientes', false]);
    assert.equal(named.preview, undefined, 'nada para mostrar');
    const auto = await kernel.execute({ code: `vendas = ${lista(3)}`, name: 'df_4', auto: true, nodes: {} }, handlers().h);
    assert.deepEqual([auto.node?.name, auto.node?.adopted, auto.node?.rows], ['vendas', true, 3]);
    const owned = await kernel.execute({ code: 'vendas[0]["id"] = 9', name: 'df_7', auto: true, taken: ['vendas'], nodes: {} }, handlers().h);
    assert.deepEqual([owned.objects!.map((o) => o.name), owned.node], [['vendas'], null], 'alterar o nó de outra célula não adota o nome dele');
    const many = await kernel.execute({ code: `a1 = ${lista(1)}\na2 = ${lista(1)}`, name: 'df_5', auto: true, nodes: {} }, handlers().h);
    assert.equal(many.node, null, 'vários objetos e nenhum com o nome do nó: a pessoa escolhe');
    assert.deepEqual(many.objects!.map((o) => o.name).sort(), ['a1', 'a2']);
    const chosen = await kernel.execute({ code: `a2 = ${lista(5)}\na1 = ${lista(1)}`, name: 'a2', nodes: {} }, handlers().h);
    assert.deepEqual([chosen.node?.name, chosen.node?.rows], ['a2', 5]);
    // nada novo: não reatribuiu nem alterou
    const read = await kernel.execute({ code: 'print(len(clientes))', name: 'df_6', auto: true, nodes: {} }, handlers().h);
    assert.deepEqual(read.objects, []);
    assert.equal(read.node, null);
  });

  it('alteração no lugar conta como objeto da célula; nó vindo do SQL (injetado) não', { skip }, async () => {
    const code = kernel.info.pandas ? 'import pandas as pd\nbase = pd.DataFrame({"v": [1, 2]})' : 'base = [{"v": 1}, {"v": 2}]';
    await run(code, handlers().h);
    const mut = await kernel.execute({ code: kernel.info.pandas ? 'base["w"] = base["v"] * 2' : 'base[0]["v"] = 10', name: 'df_7', auto: true, nodes: {} }, handlers().h);
    assert.deepEqual(mut.objects!.map((o) => o.name), ['base']);
    const inj = await kernel.execute({ code: 'n = len(vendas)', name: 'df_8', auto: true, nodes: { vendas: 7 } }, handlers(async () => VENDAS).h);
    assert.equal(inj.ok, true, JSON.stringify(inj.error));
    assert.deepEqual(inj.objects, []);
  });

  it('nó que a célula muda com o mesmo nome (`fresh`): vem de novo a cada execução, e a resposta diz o que foi trocado', { skip }, async () => {
    const grow = kernel.info.pandas ? 'vendas = pd.concat([vendas, vendas.head(1)])' : 'vendas = list(vendas) + list(vendas)[:1]';
    const code = `${kernel.info.pandas ? 'import pandas as pd\n' : ''}${grow}\nprint(len(vendas))`;
    for (const time of [1, 2, 3]) {
      const { h, got } = handlers(async () => VENDAS);
      const r = await kernel.execute({ code, name: 'cresce', nodes: { vendas: 70 }, fresh: ['vendas'] }, h);
      assert.deepEqual([r.ok, got.stdout, r.injected], [true, '3\n', ['vendas']], `execução ${time}: ${JSON.stringify(r.error)}`);
      assert.ok(r.objects!.some((o) => o.name === 'vendas' && o.rows === 3));
    }
    // quem só lê, na mesma versão, usa a variável que está lá; e uma célula que falha também diz o que trocou
    const read = handlers();
    assert.deepEqual([(await kernel.execute({ code: 'print(len(vendas))', name: 'le', nodes: { vendas: 70 } }, read.h)).injected, read.got.stdout], [[], '3\n']);
    const broken = await kernel.execute({ code: 'vendas = vendas + naoexiste', name: 'falha', nodes: { vendas: 70 }, fresh: ['vendas'] }, handlers(async () => VENDAS).h);
    assert.deepEqual([broken.ok, broken.injected], [false, ['vendas']]);
  });

  it('dbaser.table() e dbaser.write() de um nome que é variável daqui: a célula está rodando, então o próprio Python manda a tabela', { skip }, async () => {
    const { h, got } = handlers(async (method, params) => (method === 'table' || !params.table ? { format: 'variable', missing: 'não há' } : { rows: 2 }));
    const r = await run('minha = [{"a": 1}, {"a": 2}]\nprint(len(dbaser.table("minha")), dbaser.write("minha", file="x.csv")["rows"])', h);
    assert.deepEqual([r.ok, got.stdout], [true, '2 2\n'], JSON.stringify(r.error));
    assert.deepEqual(got.rpcs.map(([m, p]) => [m, p.node, !!p.table]), [['table', undefined, false], ['write', 'minha', false], ['write', 'minha', true]]);
    const none = await run('dbaser.table("nenhuma")', handlers(async () => ({ format: 'variable', missing: 'não há' })).h);
    assert.deepEqual([none.ok, none.error?.message], [false, 'não há']);
  });

  it('as colunas como ficam no DuckDB, com o tipo: índice com significado, nomes repetidos, só as primeiras linhas', { skip }, async () => {
    const schema = async (code: string) => {
      const r = await kernel.execute({ code, name: 'df_10', auto: true, nodes: {} }, handlers().h);
      assert.equal(r.ok, true, JSON.stringify(r.error));
      return r.objects![0]!.schema!.map((c) => [c.name, c.type]);
    };
    assert.deepEqual(await schema('esq = [{"n": 1, "x": None, "s": "a"}, {"n": 2, "x": 1.5, "s": None}]'), [['n', 'BIGINT'], ['x', 'DOUBLE'], ['s', 'VARCHAR']]);
    if (!kernel.info.pandas) return;
    await run('import pandas as pd', handlers().h);
    assert.deepEqual(await schema('esq = pd.DataFrame({"g": ["a", "b"], "v": [1.5, 2.0], "d": pd.to_datetime(["2026-01-01", "2026-01-02"]).as_unit("us")}).set_index("g")'), [['g', 'VARCHAR'], ['v', 'DOUBLE'], ['d', 'TIMESTAMP']]);
    assert.deepEqual(await schema('esq = pd.DataFrame([[1, True]], columns=["a", "A"])'), [['a', 'BIGINT'], ['A_2', 'BOOLEAN']]);
    assert.deepEqual(await schema('esq = pd.DataFrame({"a": range(3)}).a'), [['a', 'BIGINT']], 'Series');
    // sem como descrever (o índice repete uma coluna): a célula roda assim mesmo
    const odd = await kernel.execute({ code: 'esq = pd.DataFrame({"a": [1]}, index=pd.Index([5], name="a"))', name: 'df_11', auto: true, nodes: {} }, handlers().h);
    assert.deepEqual([odd.ok, odd.objects![0]!.columns, odd.objects![0]!.schema], [true, ['a'], null]);
  });

  it('pedidos entre execuções: exportar uma tabela, renomear e apagar a variável; recusa com célula rodando', { skip }, async () => {
    await run('tab_x = [{"a": 1}, {"a": 2}]', handlers().h);
    const out = (await kernel.op('export', 'tab_x')) as TablePayload;
    if (out.format === 'json') assert.deepEqual(out.rows, [[1], [2]]);
    else assert.match(out.path, /\.parquet$/);
    await kernel.op('rename', 'tab_x', { to: 'tab_y' });
    const after = handlers();
    await run('print("tab_x" in dir(), len(tab_y))', after.h);
    assert.equal(after.got.stdout, 'False 2\n');
    await kernel.op('del', 'tab_y');
    await assert.rejects(kernel.op('export', 'tab_y'), /not a table/);
    const pending = run('import time\ntime.sleep(0.5)', handlers().h);
    await assert.rejects(kernel.op('export', 'df_9'), /running a cell/);
    await pending;
  });

  it('autocomplete: o que uma célula importou e definiu, e o que há dentro de um módulo ou objeto, sem executar propriedades', { skip }, async () => {
    await run(
      [
        'import os.path as osp, json as js',
        'class Loja:',
        '    imposto = 0.1',
        '    lida = 0',
        '    def vender(self): pass',
        '    @staticmethod',
        '    def nova(): pass',
        '    @property',
        '    def total(self):',
        '        Loja.lida += 1',
        '        return Loja()',
        '    def __getattr__(self, name):',
        '        Loja.lida += 1',
        '        raise AttributeError(name)',
        'loja = Loja()',
        'loja.dona = "Ana"',
        '_interno = 1',
      ].join('\n'),
      handlers().h,
    );
    const complete = async (path: string) => new Map(((await kernel.op('complete', path)) as PyName[]).map((n) => [n.name, n]));
    const top = await complete('');
    assert.deepEqual(
      ['js', 'osp', 'Loja', 'loja', 'dbaser'].map((n) => top.get(n)?.kind),
      ['module', 'module', 'class', 'variable', 'module'],
    );
    assert.equal(top.get('loja')?.type, 'Loja');
    assert.equal(top.has('_interno'), false);
    assert.equal((await complete('js')).get('dumps')?.kind, 'function');
    assert.equal((await complete('js.decoder')).get('JSONDecoder')?.kind, 'class');
    const inside = await complete('loja');
    assert.deepEqual(
      ['vender', 'nova', 'imposto', 'dona', 'total'].map((n) => inside.get(n)?.kind),
      ['function', 'function', 'variable', 'variable', 'property'],
    );
    assert.equal((await complete('loja.dona')).get('upper')?.kind, 'function');
    // `loja.total` é uma propriedade: o que há dentro dela só se saberia executando
    assert.equal((await complete('loja.total')).size, 0);
    assert.equal((await complete('nao_existe')).size, 0);
    const after = handlers();
    await run('print(Loja.lida)', after.h);
    assert.equal(after.got.stdout, '0\n');
  });

  it('dbaser.sql e dbaser.save passam pela extensão; erro da extensão vira exceção no Python', { skip }, async () => {
    const { h, got } = handlers(async (method, params) => {
      if (method === 'sql' && params.connection === 'nada') throw new Error('Connection not found: nada');
      if (method === 'sql') return VENDAS;
      return null;
    });
    const r = await run(
      'v = dbaser.sql("SELECT * FROM vendas")\ndbaser.save("copia", v)\ntry:\n    dbaser.sql("SELECT 1", connection="nada")\nexcept dbaser.DbaserError as e:\n    print("erro:", e)',
      h,
    );
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.deepEqual(got.rpcs.map(([m]) => m), ['sql', 'save', 'sql']);
    // `vendas` é uma variável do Python (teste anterior): a consulta no DuckDB do notebook a leva junto; `v` não é citada
    assert.deepEqual(Object.keys(got.rpcs[0]![1].tables as object), ['vendas']);
    assert.deepEqual(Object.keys(got.rpcs[2]![1].tables as object), [], 'numa conexão do DBaser nada vai junto');
    assert.equal(got.rpcs[1]![1].name, 'copia');
    assert.equal(got.stdout, 'erro: Connection not found: nada\n');
  });

  it('interromper: um laço em Python para com KeyboardInterrupt e o processo continua vivo', { skip }, async () => {
    const pending = run('i = 0\nwhile True:\n    i += 1', handlers().h);
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(await kernel.interrupt(), 'interrupted');
    const r = await pending;
    assert.equal(r.ok, false);
    assert.equal(r.error!.name, 'KeyboardInterrupt');
    assert.ok(kernel.alive);
    const after = handlers();
    await run('print(i > 0)', after.h);
    assert.equal(after.got.stdout, 'True\n');
  });

  it('interromper o que não volta (chamada nativa): o processo é morto e a célula diz que as variáveis se perderam', { skip }, async () => {
    const k = await PythonKernel.start({ command: python!.command, script, cwd: tmp, tmpDir: tmp });
    try {
      // o PID do Python que roda o código (num venv do Windows, o executável é um lançador e este é outro processo)
      const pid = handlers();
      await k.execute({ code: 'import os\nprint(os.getpid())', name: 'pid', nodes: {} }, pid.h);
      const real = Number(pid.got.stdout.trim());
      const pending = k.execute({ code: 'import time\ntime.sleep(60)', name: 'dorme', nodes: {} }, handlers().h);
      await new Promise((res) => setTimeout(res, 300));
      const how = await k.interrupt(1000);
      const r = await pending;
      assert.equal(r.ok, false);
      if (how === 'killed') {
        assert.equal(k.alive, false);
        assert.match(r.error!.message, /variables were lost/);
        const alive = () => {
          try {
            process.kill(real, 0);
            return true;
          } catch {
            return false;
          }
        };
        for (let i = 0; i < 50 && alive(); i++) await new Promise((res) => setTimeout(res, 100));
        assert.equal(alive(), false, 'o Python que estava travado também morreu (não só o lançador)');
      } else assert.equal(r.error!.name, 'KeyboardInterrupt'); // em alguns sistemas o sleep é interrompível
    } finally {
      await k.kill();
    }
  });

  it('findPython: sem candidato que funcione, a mensagem diz onde escolher outro', async () => {
    await assert.rejects(findPython([['dbaser-nao-existe-python']], 3000), /Select Python Interpreter/);
  });
});

describe('os Pythons deste computador (pythonEnvs)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dbaser-envs-'));
  after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 }));

  it('py -0p: os caminhos de cada versão, com espaço no nome e a marca da padrão', () => {
    const out = ' -V:3.14 *        C:\\Users\\ana maria\\Python314\\python.exe\r\n -V:3.12          C:\\Python312\\python.exe\r\n -V:Astral/x      \r\n';
    assert.deepEqual(launcherPaths(out), ['C:\\Users\\ana maria\\Python314\\python.exe', 'C:\\Python312\\python.exe']);
    assert.deepEqual(launcherPaths('No installed Pythons found!'), []);
  });

  it('pasta sem ambiente, pasta que não existe e pyvenv.cfg sem Python: nada', () => {
    mkdirSync(join(tmp, 'vazio'));
    mkdirSync(join(tmp, 'quebrado'));
    writeFileSync(join(tmp, 'quebrado', 'pyvenv.cfg'), '');
    assert.deepEqual(venvsIn([tmp, join(tmp, 'nao-existe')]), []);
  });

  it('acha o ambiente virtual do projeto, diz a versão e o nome dele, e não o repete', async (ctx) => {
    const python = await findPython(candidates).catch(() => undefined);
    if (!python) return ctx.skip('sem Python nesta máquina');
    const [cmd, ...args] = python.command;
    execFileSync(cmd!, [...args, '-m', 'venv', '--without-pip', join(tmp, '.meu-env')]);
    const [found, ...others] = venvsIn([tmp, tmp]);
    assert.ok(found && existsSync(found));
    assert.equal(others.length, 0);
    assert.equal(envName(found), '.meu-env');
    const env = await probePython([found]);
    assert.deepEqual({ ...env, version: /^3\.\d+\.\d+$/.test(env?.version ?? '') }, { executable: found, version: true, name: '.meu-env', pandas: false, pyarrow: false });
    const list = await listPythons([[found], ['dbaser-nao-existe-python'], python.command, [found], python.command]);
    assert.equal(list.filter((e) => samePython(e.executable, found)).length, 1);
    assert.equal(list.length, 2, JSON.stringify(list));
    // o que o processo das células diz ser é o mesmo que a lista mostra (é assim que se sabe se ele precisa ser trocado)
    const kernel = await PythonKernel.start({ command: [found], script, cwd: tmp, tmpDir: tmp });
    assert.ok(samePython(kernel.info.executable, found), `${kernel.info.executable} ${found}`);
    assert.ok(!samePython(kernel.info.executable, list.find((e) => e.name !== '.meu-env')!.executable));
    await kernel.kill();
  });

  it('um executável que não é Python não entra', async () => {
    assert.equal(await probePython([process.execPath], 5000), undefined);
  });
});
