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
  /** Nome do nó (aparece no traceback como o "arquivo"). */
  name: string;
  /** Os nós que já têm resultado no pipeline, com a versão: os citados viram variáveis. */
  nodes: Record<string, number>;
}

export interface CellHandlers {
  stream(name: 'stdout' | 'stderr', text: string): void;
  display(data: Record<string, string>): void;
  /** Pedido do código da célula (`dbaser.table`, `dbaser.sql`...): o que devolver vai como resposta; exceção vira erro no Python. */
  rpc(method: string, params: Record<string, unknown>): Promise<unknown>;
}

export interface CellResult {
  ok: boolean;
  /** A última expressão da célula era uma tabela: é o resultado do nó. */
  table?: TablePayload;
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
      this.send({ type: 'execute', id, code: run.code, name: run.name, nodes: run.nodes });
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
    } catch {
      /* já fechado */
    }
    this.child.kill();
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
      case 'done': {
        if (!running || msg.id !== running.id) break;
        const result: CellResult = { ok: msg.ok === true };
        if (msg.table && typeof msg.table === 'object') result.table = msg.table as TablePayload;
        if (msg.error && typeof msg.error === 'object') {
          const e = msg.error as Record<string, unknown>;
          result.error = { name: String(e.name ?? 'Error'), message: String(e.message ?? ''), traceback: String(e.traceback ?? '') };
        }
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
 * O primeiro Python que funciona entre os candidatos (`[['py', '-3'], ['python']]`), com a versão. Exige 3.8+. Sem nenhum, a mensagem
 * diz onde configurar (`dbaser.python.path`).
 */
export async function findPython(candidates: string[][], timeoutMs = 10_000): Promise<{ command: string[]; version: string }> {
  const tried: string[] = [];
  for (const command of candidates) {
    const [cmd, ...args] = command;
    if (!cmd) continue;
    tried.push(command.join(' '));
    const out = await new Promise<string | undefined>((resolve) => {
      let text = '';
      let child: ChildProcess;
      try {
        child = spawn(cmd, [...args, '-c', 'import sys; print("%d.%d.%d" % sys.version_info[:3]); print(sys.version_info >= (3, 8))'], { windowsHide: true });
      } catch {
        resolve(undefined);
        return;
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
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve(code === 0 ? text : undefined);
      });
    });
    const [version, ok] = (out ?? '').trim().split(/\r?\n/);
    if (version && ok === 'True') return { command, version };
  }
  throw new Error(t('Python 3.8+ was not found (tried: {0}). Install it, or set the "dbaser.python.path" setting to the interpreter.', tried.join(', ')));
}
