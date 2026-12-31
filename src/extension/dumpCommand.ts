import { createWriteStream } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createGzip } from 'node:zlib';
import * as vscode from 'vscode';
import type { ConnectionManager } from '../core/connections';
import { dumpFlavor, dumpKinds } from '../core/dump';
import { DumpCancelled, runDump, type DumpProgress, type DumpSummary } from '../core/dumper';
import type { ErdModel, ErdTable } from '../core/erd';
import { num, t, tn } from '../core/i18n';
import type { Driver, NodeRef } from '../core/types';
import type { QueryRunner } from './runner';

// ---------------------------------------------------------------------------------------------------------------------
// "Fazer dump…": escolhe o que entra (estrutura e/ou dados, quais tabelas, extras), onde salvar, e roda `core/dumper` com barra de
// progresso cancelável. O arquivo é um script SQL (ou `.sql.gz`) que o próprio DBaser restaura: abra no editor ligado ao banco de
// destino e execute.
// ---------------------------------------------------------------------------------------------------------------------

export interface DumpTarget {
  connectionId: string;
  /** Esquema/banco do dump; sem isso, a conexão inteira (o que o diagrama ER abre). */
  ref?: NodeRef;
  /** A sessão é a de um banco aberto por dentro de uma conexão (PostgreSQL com todos os bancos). */
  scoped?: boolean;
  /** Para o nome do arquivo e o cabeçalho: "conexão › banco". */
  name: string;
}

interface Deps {
  manager: ConnectionManager;
  runner: QueryRunner;
  /** Lembra a última pasta usada. */
  state: vscode.Memento;
}

const STATE_DIR = 'dbaser.dumpDir';

type Mode = 'both' | 'structure' | 'data';
interface PickItem<T> extends vscode.QuickPickItem {
  value: T;
}

const stamp = (d = new Date()) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
const safe = (s: string) => s.replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^_+|_+$/g, '') || 'dump';
const mb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Um arquivo de saída com contrapressão (o dump de um banco grande não cabe na memória) e compactação opcional. */
function openSink(path: string, gzip: boolean) {
  const file = createWriteStream(path);
  const target = gzip ? createGzip() : file;
  if (gzip) (target as ReturnType<typeof createGzip>).pipe(file);
  let failure: Error | undefined;
  file.on('error', (e) => (failure = e));
  target.on('error', (e: Error) => (failure = e));
  return {
    write: (chunk: string) =>
      new Promise<void>((resolve, reject) => {
        if (failure) return reject(failure);
        if (target.write(chunk, 'utf8')) resolve();
        else target.once('drain', () => resolve());
      }),
    end: () =>
      new Promise<void>((resolve, reject) => {
        if (failure) return reject(failure);
        file.once('finish', () => resolve());
        file.once('error', reject);
        target.end();
      }),
    abort: async () => {
      target.destroy();
      file.destroy();
      await rm(path, { force: true });
    },
  };
}

export async function dumpCommand(deps: Deps, target: DumpTarget): Promise<void> {
  const { manager, runner } = deps;
  const config = manager.get(target.connectionId);
  if (!config) return;
  if (!dumpFlavor(config.kind)) {
    void vscode.window.showInformationMessage(t('Dump is only available for {0} SQL database types (PostgreSQL, MySQL/MariaDB, SQL Server, SQLite and DuckDB).', dumpKinds().length));
    return;
  }

  // ---- o que as tabelas do escopo são --------------------------------------------------------------------------------
  let model: ErdModel;
  try {
    model = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Reading the database tables…') }, () =>
      runner.exclusive(target.connectionId, async (d) => {
        if (!d.erd) throw new Error(t('This connection type does not list the database tables.'));
        return d.erd(target.ref, { maxTables: 1_000_000 });
      }),
    );
  } catch (e) {
    void vscode.window.showErrorMessage(t('Could not read the tables: {0}', e instanceof Error ? e.message : String(e)));
    return;
  }
  const available = model.tables.filter((t) => !t.external);
  if (available.length === 0) {
    void vscode.window.showInformationMessage(t('There are no tables in this database to dump.'));
    return;
  }

  // ---- 1. o que incluir -----------------------------------------------------------------------------------------------
  const mode = await vscode.window.showQuickPick<PickItem<Mode>>(
    [
      { label: `$(database) ${t('Structure and data')}`, description: t('the full dump (recommended)'), value: 'both' },
      { label: `$(symbol-structure) ${t('Structure only')}`, description: t('tables, views, indexes, keys, triggers…, without the rows'), value: 'structure' },
      { label: `$(table) ${t('Data only')}`, description: t('INSERTs, to load into tables that already exist'), value: 'data' },
    ],
    { title: t('Dump of {0}', target.name), placeHolder: t('What to include in the dump?'), ignoreFocusOut: true },
  );
  if (!mode) return;

  // ---- 2. quais tabelas -----------------------------------------------------------------------------------------------
  const candidates = available.filter((t) => mode.value !== 'data' || t.kind === 'table');
  const schemaOf = (t: ErdTable) => (t.path.length >= 2 ? t.path[t.path.length - 2]! : '');
  const items: Array<PickItem<ErdTable> | vscode.QuickPickItem> = [];
  const schemas = [...new Set(candidates.map(schemaOf))].sort((a, b) => a.localeCompare(b));
  for (const schema of schemas) {
    if (schemas.length > 1 || schema) items.push({ label: schema || t('no schema'), kind: vscode.QuickPickItemKind.Separator });
    for (const tbl of candidates.filter((c) => schemaOf(c) === schema).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))) {
      items.push({ label: tbl.kind === 'view' ? `$(eye) ${tbl.name}` : `$(table) ${tbl.name}`, description: tbl.kind === 'view' ? t('view (structure only)') : tn('{0} column', '{0} columns', tbl.columns.length), value: tbl, picked: true } as PickItem<ErdTable>);
    }
  }
  const chosen = (await vscode.window.showQuickPick(items, {
    title: t('Dump of {0}: which tables?', target.name),
    placeHolder: tn('{0} table; uncheck the ones to leave out', '{0} tables; uncheck the ones to leave out', candidates.length),
    canPickMany: true,
    matchOnDescription: true,
    ignoreFocusOut: true,
  })) as Array<PickItem<ErdTable>> | undefined;
  if (!chosen) return;
  if (chosen.length === 0) {
    void vscode.window.showInformationMessage(t('No table chosen: nothing to do.'));
    return;
  }
  const keys = chosen.map((c) => c.value.key);

  // ---- 3. extras ------------------------------------------------------------------------------------------------------
  const structure = mode.value !== 'data';
  const settings = vscode.workspace.getConfiguration('dbaser');
  const extras: Array<PickItem<'programmable' | 'triggers' | 'permissions' | 'drop' | 'gzip'>> = [
    ...(structure
      ? ([
          { label: t('Functions, procedures, types and sequences'), description: t('what the tables and triggers use'), value: 'programmable', picked: true },
          { label: t('Triggers'), value: 'triggers', picked: settings.get<boolean>('ddl.triggers', true) },
          { label: t('Permissions (GRANT/DENY, owner)'), description: t('becomes an error when restoring on a server that does not have those users'), value: 'permissions', picked: false },
          { label: t('Delete (DROP) what already exists before creating'), description: t('to restore over an old copy'), value: 'drop', picked: false },
        ] as const)
      : []),
    { label: t('Compress (.sql.gz)'), description: t('much smaller; DBaser opens the text, but the gz must be decompressed before restoring'), value: 'gzip', picked: false },
  ];
  const picked = await vscode.window.showQuickPick(extras, { title: t('Dump of {0}: extras', target.name), placeHolder: t('Check what to include'), canPickMany: true, ignoreFocusOut: true });
  if (!picked) return;
  const has = (v: string) => picked.some((p) => p.value === v);
  const gzip = has('gzip');

  // ---- 4. onde salvar -------------------------------------------------------------------------------------------------
  const remembered = deps.state.get<string>(STATE_DIR);
  const folder = remembered ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? homedir();
  const fileName = `${safe(target.name)}-${stamp()}.sql${gzip ? '.gz' : ''}`;
  const uri = await vscode.window.showSaveDialog({
    title: t('Save the dump'),
    defaultUri: vscode.Uri.file(join(folder, fileName)),
    filters: gzip ? { [t('Compressed SQL')]: ['gz'] } : { SQL: ['sql'] },
    saveLabel: t('Save dump'),
  });
  if (!uri) return;
  const path = gzip && !uri.fsPath.endsWith('.gz') ? `${uri.fsPath}.gz` : uri.fsPath;
  await deps.state.update(STATE_DIR, dirname(path));

  // ---- 5. rodar -------------------------------------------------------------------------------------------------------
  const sink = openSink(path, gzip);
  const controller = new AbortController();
  let summary: DumpSummary | undefined;
  try {
    summary = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t('Dump of {0}', target.name), cancellable: true },
      async (progress, token) => {
        let running: Driver | undefined;
        token.onCancellationRequested(() => {
          controller.abort();
          void running?.cancel?.(); // interrompe a consulta em andamento; o resto o próprio dump vê pelo sinal
        });
        let last = 0;
        const onProgress = (p: DumpProgress) => {
          const done = p.tableCount > 0 ? Math.min(99, ((p.tableIndex - (p.phase === 'data' ? 0.5 : 1)) / p.tableCount) * 100) : 0;
          const step = Math.max(0, done - last);
          last = Math.max(last, done);
          const count = p.tableCount > 0 ? ` ${t('({0} of {1})', p.tableIndex, p.tableCount)}` : '';
          const rows = p.rows > 0 ? ` · ${tn('{1} row', '{1} rows', p.rows, num(p.rows))}` : '';
          progress.report({ message: `${p.label}${count}${rows}`, increment: step });
        };
        return runner.exclusive(target.connectionId, (d) => {
          running = d;
          return runDump(
            d,
            config.kind,
            {
              ...(target.ref ? { scope: target.ref } : {}),
              ...(target.scoped ? { scoped: true } : {}),
              keys,
              structure,
              data: mode.value !== 'structure',
              programmable: has('programmable'),
              drop: has('drop'),
              triggers: has('triggers'),
              permissions: has('permissions'),
              origin: target.name,
            },
            (chunk) => sink.write(chunk),
            { progress: onProgress, signal: controller.signal },
          );
        });
      },
    );
    await sink.end();
  } catch (e) {
    await sink.abort().catch(() => undefined);
    if (e instanceof DumpCancelled || controller.signal.aborted) void vscode.window.showInformationMessage(t('Dump cancelled; the partial file was deleted.'));
    else void vscode.window.showErrorMessage(t('The dump failed: {0} (the partial file was deleted)', e instanceof Error ? e.message : String(e)));
    return;
  }

  // ---- 6. pronto ------------------------------------------------------------------------------------------------------
  const size = (await stat(path).catch(() => undefined))?.size ?? summary.bytes;
  const parts = [tn('{0} table', '{0} tables', summary.tables), ...(summary.views > 0 ? [tn('{0} view', '{0} views', summary.views)] : []), ...(summary.rows > 0 ? [tn('{1} row', '{1} rows', summary.rows, num(summary.rows))] : []), mb(size)];
  const warn = summary.warnings.length > 0 ? ` ${tn('{0} warning (at the end of the file).', '{0} warnings (at the end of the file).', summary.warnings.length)}` : '';
  const openLabel = t('Open');
  const showLabel = t('Show in folder');
  const buttons = [...(gzip ? [] : [openLabel]), showLabel];
  void vscode.window.showInformationMessage(t('Dump ready: {0} — {1}.{2}', parts.join(' · '), basename(path), warn), ...buttons).then(async (b) => {
    if (b === openLabel) await vscode.window.showTextDocument(vscode.Uri.file(path), { preview: true });
    else if (b === showLabel) await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path));
  });
}
