import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { t } from './i18n';
import type { JsonValue } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// O processo Python das células de notebook (python/dbaser_kernel.py), visto da extensão: inicia, executa uma célula por vez,
// responde aos pedidos que o código da célula faz (ler um nó, rodar SQL numa conexão, guardar uma tabela) e interrompe.
// Protocolo: JSON, uma mensagem por linha (ver o cabeçalho do .py). Sem `vscode`: os testes rodam com o Python da máquina.
// ---------------------------------------------------------------------------------------------------------------------

export interface PythonInfo {
  python: string;
  executable: string;
  pandas: boolean;
  pyarrow: boolean;
}

/** Uma tabela indo ou vindo do Python: linhas em JSON, ou um arquivo Parquet (com pandas + pyarrow dos dois lados). */
export type TablePayload =
  | { format: 'json'; columns: { name: string; type: string; family?: string }[]; rows: JsonValue[][] }
  | { format: 'parquet'; path: string };

export interface PythonError {
  name: string;
  message: string;
  traceback: string;
}

export interface CellRun {
  code: string;
  /** Nome do nó (aparece no traceback como o "arquivo"; é o nome da variável que entra no pipeline). */
  name: string;
  /** O nome do nó foi dado automaticamente (`df_N`): se a célula criar uma tabela só, o nó adota o nome dela. */
  auto?: boolean;
  /** Quantas linhas da última expressão mandar para mostrar. */
  preview?: number;
  /** Nomes que já são nós de outras células: o nome automático não os adota. */
  taken?: string[];
  /** Os nós guardados no DuckDB do notebook (vindos do SQL), com a versão: os citados viram variáveis. */
  nodes: Record<string, number>;
  /** Dos `nodes`, os que a célula muda ou refaz com o mesmo nome: vêm de novo a cada execução, para ela partir sempre do original. */
  fresh?: string[];
}

/** Uma tabela que a célula criou, reatribuiu ou alterou (só a descrição; o dado fica no processo Python). */
export interface PyObject {
  name: string;
  kind: 'DataFrame' | 'Series' | 'Table' | 'list';
  rows: number;
  columns: string[];
  /** As colunas como ficam quando a tabela vai para o DuckDB (o índice com significado é uma delas), com o tipo que terão lá. */
  schema?: { name: string; type: string }[] | null;
}

/** Um nome que existe no processo Python: uma variável, ou o que há dentro de um módulo ou objeto. */
export interface PyName {
  name: string;
  kind: 'module' | 'class' | 'function' | 'variable' | 'property';
  /** O tipo de uma variável (`DataFrame`). */
  type?: string;
}

export interface CellHandlers {
  stream(name: 'stdout' | 'stderr', text: string): void;
  display(data: Record<string, string>): void;
  /** Pedido do código da célula (`dbaser.table`, `dbaser.sql`...): o que devolver vai como resposta; exceção vira erro no Python. */
  rpc(method: string, params: Record<string, unknown>): Promise<unknown>;
}

export interface CellResult {
  ok: boolean;
  /** As tabelas que a célula criou, reatribuiu ou alterou. */
  objects?: PyObject[];
  /** Os nós que viraram variáveis agora, por cima do que havia com esses nomes. */
  injected?: string[];
  /** A que entra no pipeline (`adopted`: era um nome automático e o nó passou a se chamar como a variável). */
  node?: { name: string; adopted: boolean; rows: number; columns: string[] } | null;
  /** As primeiras linhas da última expressão, se ela for uma tabela (para mostrar), e quantas linhas ela tem. */
  preview?: TablePayload;
  previewTotal?: number;
  error?: PythonError;
}

export interface StartOptions {
  /** Comando do Python e argumentos fixos (`['py', '-3']`, `['C:/venv/Scripts/python.exe']`). */
  command: string[];
  script: string;
  cwd: string;
  /** Pasta para os Parquet trocados com a extensão. */
  tmpDir: string;
  /** Quanto esperar o "hello" (importar o módulo, iniciar o interpretador). */
  timeoutMs?: number;
}

interface Running {
  id: string;
  handlers: CellHandlers;
  resolve: (r: CellResult) => void;
  /** Respostas a pedidos ainda em andamento: o "done" espera por elas. */
  work: Promise<unknown>[];
}

/** O texto de diagnóstico que o Python deixou no stderr (mantém só o fim). */
const tail = (s: string) => (s.length > 4000 ? `…${s.slice(-4000)}` : s);

export class PythonKernel {
  private seq = 0;
  private running?: Running;
  private stderrText = '';
  private exited = false;
  /** Chamado quando o processo termina sozinho ou é morto. */
  onExit?: (code: number | null) => void;
  private readonly ops = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(private readonly child: ChildProcess, readonly info: PythonInfo) {}

  /** Inicia o processo e espera ele se apresentar. Falha com uma mensagem que diz o que fazer (Python ausente, versão, etc.). */
  static start(options: StartOptions): Promise<PythonKernel> {
    const [cmd, ...args] = options.command;
    if (!cmd) return Promise.reject(new Error(t('No Python command.')));
    const child = spawn(cmd, [...args, '-X', 'utf8', options.script], {
      cwd: options.cwd,
      env: { ...process.env, DBASER_TMP: options.tmpDir, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', MPLBACKEND: 'Agg' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return new Promise((resolve, reject) => {
      let stderr = '';
      let kernel: PythonKernel | undefined;
      const fail = (message: string) => {
        if (kernel) return;
        child.kill();
        reject(new Error(message));
      };
      const timer = setTimeout(() => fail(t('Python did not start in time ({0}).', options.command.join(' '))), options.timeoutMs ?? 30_000);
      child.on('error', (e) => {
        clearTimeout(timer);
        fail(t('Could not start Python ({0}): {1}', options.command.join(' '), e.message));
      });
      child.stderr!.setEncoding('utf8');
      child.stderr!.on('data', (chunk: string) => {
        if (kernel) kernel.onStderr(chunk);
        else stderr = tail(stderr + chunk);
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        if (kernel) kernel.onProcessExit(code);
        else fail(t('Python exited before starting (code {0}). {1}', String(code), stderr.trim()));
      });
      const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
      lines.on('line', (line) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return; // não é do protocolo (não deveria acontecer: o stdout da célula vai por outro caminho)
        }
        if (!kernel) {
          if (msg.type !== 'hello') return;
          clearTimeout(timer);
          kernel = new PythonKernel(child, {
            python: String(msg.python ?? ''),
            executable: String(msg.executable ?? ''),
            pandas: msg.pandas === true,
            pyarrow: msg.pyarrow === true,
          });
          resolve(kernel);
          return;
        }
        kernel.onMessage(msg);
      });
    });
  }

  get alive(): boolean {
    return !this.exited;
  }

  get busy(): boolean {
    return this.running !== undefined;
  }

  /** Executa uma célula. Uma por vez: o notebook já executa em fila. */
  execute(run: CellRun, handlers: CellHandlers): Promise<CellResult> {
    if (this.exited) return Promise.resolve({ ok: false, error: { name: 'DbaserError', message: t('The Python process is not running.'), traceback: '' } });
    if (this.running) return Promise.reject(new Error(t('Python is already running a cell.')));
    const id = `e${++this.seq}`;
    return new Promise((resolve) => {
      this.running = { id, handlers, resolve, work: [] };
      this.send({ type: 'execute', id, code: run.code, name: run.name, nodes: run.nodes, fresh: run.fresh ?? [], auto: run.auto === true, preview: run.preview ?? 200, taken: run.taken ?? [] });
    });
  }

  /**
   * Pedido entre execuções: `export` (uma tabela do Python, para o DuckDB do notebook), `del` (apaga a variável), `rename` (`to`),
   * `complete` (o que pode vir depois de `name.`, para o autocomplete: uma lista de `PyName`).
   * Recusado com uma célula rodando (o Python só atende um por vez).
   */
  op(op: 'export' | 'del' | 'rename' | 'complete', name: string, extra: { to?: string } = {}): Promise<unknown> {
    if (this.exited) return Promise.reject(new Error(t('The Python process is not running.')));
    if (this.running) return Promise.reject(new Error(t('Python is running a cell: wait for it to finish.')));
    const id = `o${++this.seq}`;
    return new Promise((resolve, reject) => {
      this.ops.set(id, { resolve, reject });
      this.send({ type: 'op', id, op, name, ...extra });
    });
  }

  /**
   * Pede ao Python para parar (KeyboardInterrupt na célula). Se em `graceMs` a célula não terminou (uma chamada nativa que não
   * volta), mata o processo: as variáveis se perdem, e a próxima célula começa um Python novo. Devolve o que aconteceu.
   */
  async interrupt(graceMs = 3000): Promise<'idle' | 'interrupted' | 'killed'> {
    const running = this.running;
    if (!running || this.exited) return 'idle';
    this.send({ type: 'interrupt' });
    const until = Date.now() + graceMs;
    while (this.running === running && !this.exited && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    if (this.running !== running) return 'interrupted';
    this.kill();
    return 'killed';
  }

  /** Encerra o processo; a promessa resolve quando ele terminou de fato (a pasta dele pode ser apagada) ou após 3 s. */
  kill(): Promise<void> {
    if (this.exited) return Promise.resolve();
    const gone = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 3000);
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    try {
      this.send({ type: 'shutdown' });
      this.child.stdin?.end();
    } catch {
      /* já fechado */
    }
    killTree(this.child);
    return gone;
  }

  private send(msg: Record<string, unknown>): void {
    if (this.exited || !this.child.stdin?.writable) return;
    this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  private onStderr(chunk: string): void {
    // o que vem pelo stderr do processo (código nativo, avisos do interpretador) aparece na célula em andamento
    if (this.running) this.running.handlers.stream('stderr', chunk);
    else this.stderrText = tail(this.stderrText + chunk);
  }

  private onProcessExit(code: number | null): void {
    this.exited = true;
    for (const op of this.ops.values()) op.reject(new Error(t('The Python process stopped (code {0}); its variables were lost.', String(code))));
    this.ops.clear();
    const running = this.running;
    this.running = undefined;
    if (running) {
      running.resolve({
        ok: false,
        error: { name: 'DbaserError', message: t('The Python process stopped (code {0}); its variables were lost.', String(code)), traceback: this.stderrText.trim() },
      });
    }
    this.onExit?.(code);
  }

  private onMessage(msg: Record<string, unknown>): void {
    const running = this.running;
    switch (msg.type) {
      case 'stream':
        if (running && msg.id === running.id) running.handlers.stream(msg.name === 'stderr' ? 'stderr' : 'stdout', String(msg.text ?? ''));
        break;
      case 'display':
        if (running && msg.id === running.id && msg.data && typeof msg.data === 'object') running.handlers.display(msg.data as Record<string, string>);
        break;
      case 'rpc': {
        const id = String(msg.id);
        if (!running) {
          this.send({ type: 'reply', id, error: t('No cell is running.') });
          break;
        }
        const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
        const job = running.handlers.rpc(String(msg.method), params).then(
          (result) => this.send({ type: 'reply', id, result: result ?? null }),
          (e) => this.send({ type: 'reply', id, error: e instanceof Error ? e.message : String(e) }),
        );
        running.work.push(job);
        break;
      }
      case 'opdone': {
        const op = this.ops.get(String(msg.id));
        if (!op) break;
        this.ops.delete(String(msg.id));
        if (typeof msg.error === 'string') op.reject(new Error(msg.error));
        else op.resolve(msg.result ?? null);
        break;
      }
      case 'done': {
        if (!running || msg.id !== running.id) break;
        const result: CellResult = { ok: msg.ok === true };
        if (msg.error && typeof msg.error === 'object') {
          const e = msg.error as Record<string, unknown>;
          result.error = { name: String(e.name ?? 'Error'), message: String(e.message ?? ''), traceback: String(e.traceback ?? '') };
        }
        if (Array.isArray(msg.objects)) result.objects = msg.objects as PyObject[];
        if (Array.isArray(msg.injected)) result.injected = msg.injected.map(String);
        if (msg.node === null || (msg.node && typeof msg.node === 'object')) result.node = msg.node as CellResult['node'];
        if (msg.preview && typeof msg.preview === 'object') result.preview = msg.preview as TablePayload;
        if (typeof msg.previewTotal === 'number') result.previewTotal = msg.previewTotal;
        void Promise.allSettled(running.work).then(() => {
          if (this.running === running) this.running = undefined;
          running.resolve(result);
        });
        break;
      }
    }
  }
}

/**
 * Mata o processo e os filhos dele. No Windows o `python.exe` de um venv (e o `py`) é um lançador que abre o Python de verdade como
 * outro processo: matar só o lançador deixaria esse Python vivo (rodando o que travou, segurando a pasta do notebook).
 */
function killTree(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid !== undefined) {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
      return;
    } catch {
      /* sem taskkill: mata ao menos o processo direto */
    }
  }
  child.kill('SIGKILL');
}

/** Roda um código curto num Python e devolve o que ele imprimiu (`undefined`: não existe, falhou ou demorou demais). */
export function askPython(command: readonly string[], code: string, timeoutMs = 10_000): Promise<string | undefined> {
  const [cmd, ...args] = command;
  return new Promise((resolve) => {
    if (!cmd) return resolve(undefined);
    let text = '';
    let child: ChildProcess;
    try {
      child = spawn(cmd, [...args, '-c', code], { windowsHide: true });
    } catch {
      return resolve(undefined);
    }
    const timer = setTimeout(() => {
      child.kill();
      resolve(undefined);
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (c: string) => (text += c));
    child.on('error', () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? text : undefined);
    });
  });
}

/**
 * O primeiro Python que funciona entre os candidatos (`[['py', '-3'], ['python']]`), com a versão. Exige 3.8+. Sem nenhum, a mensagem
 * diz onde escolher outro.
 */
export async function findPython(candidates: string[][], timeoutMs = 10_000): Promise<{ command: string[]; version: string }> {
  const tried: string[] = [];
  for (const command of candidates) {
    if (!command[0]) continue;
    tried.push(command.join(' '));
    const out = await askPython(command, 'import sys; print("%d.%d.%d" % sys.version_info[:3]); print(sys.version_info >= (3, 8))', timeoutMs);
    const [version, ok] = (out ?? '').trim().split(/\r?\n/);
    if (version && ok === 'True') return { command, version };
  }
  throw new Error(t('Python 3.8+ was not found (tried: {0}). Install it, or choose another one with "Select Python Interpreter" at the top of the notebook.', tried.join(', ')));
}
