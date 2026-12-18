// O processo Python das células de notebook (python/dbaser_kernel.py) com o Python desta máquina. Sem Python, pula.
// DBASER_TEST_PYTHON=<executável> escolhe o interpretador (ex.: um venv com pandas + pyarrow, para testar o caminho em Parquet).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { findPython, PythonKernel, type CellHandlers, type TablePayload } from '../src/core/pythonKernel';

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
    rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); // no Windows a pasta fica presa um instante depois do processo sair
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

  it('a última expressão tabular é o resultado do nó (tipos inferidos; NaN vira NULL)', { skip }, async () => {
    const { h } = handlers();
    const code = kernel.info.pandas
      ? 'import pandas as pd\npd.DataFrame({"n": [1, 2], "x": [1.5, float("nan")], "s": ["a", None]})'
      : '[{"n": 1, "x": 1.5, "s": "a"}, {"n": 2, "x": None, "s": None}]';
    const r = await run(code, h);
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.ok(r.table);
    if (r.table.format === 'json') {
      assert.deepEqual(r.table.columns.map((c) => [c.name, c.type]), [['n', 'BIGINT'], ['x', 'DOUBLE'], ['s', 'VARCHAR']]);
      assert.deepEqual(r.table.rows, [[1, 1.5, 'a'], [2, null, null]]);
    } else {
      assert.ok(kernel.info.pyarrow);
      assert.match(r.table.path, /\.parquet$/);
    }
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
      const pending = k.execute({ code: 'import time\ntime.sleep(60)', name: 'dorme', nodes: {} }, handlers().h);
      await new Promise((res) => setTimeout(res, 300));
      const how = await k.interrupt(1000);
      const r = await pending;
      assert.equal(r.ok, false);
      if (how === 'killed') {
        assert.equal(k.alive, false);
        assert.match(r.error!.message, /variables were lost/);
      } else assert.equal(r.error!.name, 'KeyboardInterrupt'); // em alguns sistemas o sleep é interrompível
    } finally {
      await k.kill();
    }
  });

  it('findPython: sem candidato que funcione, a mensagem diz qual configuração usar', async () => {
    await assert.rejects(findPython([['dbaser-nao-existe-python']], 3000), /dbaser\.python\.path/);
  });
});
