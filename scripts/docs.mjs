// Gera docs/reference.md e docs/reference.pt-BR.md (comandos, configurações, atalhos) a partir do package.json e dos package.nls*.json,
// para a referência nunca ficar diferente do que a extensão declara. Rodar: `npm run docs`. `--check` só confere se os arquivos estão em dia.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => JSON.parse(readFileSync(join(ROOT, f), 'utf8'));
const pkg = read('package.json');
const nls = { en: read('package.nls.json'), pt: read('package.nls.pt-br.json') };
const check = process.argv.includes('--check');

const text = (lang, value) => {
  const m = /^%(.+)%$/.exec(String(value ?? ''));
  if (!m) return String(value ?? '');
  const key = m[1];
  const found = nls[lang][key] ?? nls.en[key];
  if (found === undefined) throw new Error(`texto sem tradução em package.nls: ${key}`);
  return found;
};
const esc = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
const code = (v) => '`' + String(v).replace(/`/g, '\\`') + '`';

/** Atalhos: escritos à mão (não vêm do package.json: quase todos são da grade, dentro de uma webview). */
const SHORTCUTS = {
  en: [
    ['Query editors', [
      ['Ctrl+Enter (Cmd+Enter)', 'Run the selection, or the command under the cursor. Inside a notebook cell it runs the cell, and the grid opens below it'],
    ]],
    ['Grid — editing', [
      ['Double-click · Enter · F2 · just typing', 'Edit the selected cell (double-click puts the cursor where you clicked)'],
      ['Enter / Tab · Esc', 'Confirm · cancel the edit'],
      ['Shift+Enter', 'New line inside a value being edited'],
      ['Delete', 'Set the cell (or the whole selected range) to NULL'],
      ['Ctrl+S', 'Save the pending changes (data tab and editable results)'],
    ]],
    ['Grid — selecting, copying and searching', [
      ['Shift+click · Shift+arrows · Ctrl+A', 'Extend the selection · select everything'],
      ['Ctrl+C', 'Copy the selection as tab-separated text (pastes into a spreadsheet)'],
      ['Ctrl+F', 'Find in the loaded cells (Enter / Shift+Enter: next / previous, Esc: close)'],
      ['Alt+Enter', 'Open the value panel (the whole row; the selected cell in full, formatted JSON)'],
      ['Header click · Shift+click', 'Sort · add a column to the sort'],
    ]],
    ['Grid — foreign keys', [
      ['Alt+F12', 'Peek at the record the foreign key points to'],
      ['Ctrl+click on the icon', 'Open the referenced table, filtered to that record, in a tab'],
      ['Esc', 'Close the deepest peek panel'],
    ]],
    ['ER diagram', [
      ['Mouse wheel · drag the background', 'Zoom · pan'],
      ['Click · Ctrl/Shift+click · Esc', 'Highlight what is connected · add to the selection · clear'],
      ['Double-click on a table', 'Open its data tab'],
      ['F', 'Focus on the neighborhood of the selection'],
    ]],
  ],
  pt: [
    ['Editores de consulta', [
      ['Ctrl+Enter (Cmd+Enter)', 'Executa a seleção, ou o comando sob o cursor. Numa célula de notebook executa a célula, e a grade abre embaixo dela'],
    ]],
    ['Grade — edição', [
      ['Duplo clique · Enter · F2 · só digitar', 'Edita a célula selecionada (o duplo clique põe o cursor onde você clicou)'],
      ['Enter / Tab · Esc', 'Confirma · cancela a edição'],
      ['Shift+Enter', 'Quebra de linha dentro de um valor em edição'],
      ['Delete', 'Põe NULL na célula (ou em todo o intervalo selecionado)'],
      ['Ctrl+S', 'Salva as alterações pendentes (aba de dados e resultados editáveis)'],
    ]],
    ['Grade — selecionar, copiar e buscar', [
      ['Shift+clique · Shift+setas · Ctrl+A', 'Estende a seleção · seleciona tudo'],
      ['Ctrl+C', 'Copia a seleção como texto separado por tabulação (cola numa planilha)'],
      ['Ctrl+F', 'Busca nas células carregadas (Enter / Shift+Enter: próxima / anterior, Esc: fecha)'],
      ['Alt+Enter', 'Abre o painel de valor (a linha inteira; a célula selecionada completa, JSON formatado)'],
      ['Clique no cabeçalho · Shift+clique', 'Ordena · acrescenta uma coluna à ordenação'],
    ]],
    ['Grade — chaves estrangeiras', [
      ['Alt+F12', 'Espia o registro para o qual a chave estrangeira aponta'],
      ['Ctrl+clique no ícone', 'Abre a tabela referenciada, filtrada nesse registro, numa aba'],
      ['Esc', 'Fecha o painel de registro mais interno'],
    ]],
    ['Diagrama ER', [
      ['Roda do mouse · arrastar o fundo', 'Zoom · mover'],
      ['Clique · Ctrl/Shift+clique · Esc', 'Destaca o que está ligado · acrescenta à seleção · limpa'],
      ['Duplo clique numa tabela', 'Abre a aba de dados dela'],
      ['F', 'Foca na vizinhança da seleção'],
    ]],
  ],
};

const T = {
  en: {
    title: '# DBaser reference',
    intro: 'Commands, settings and keyboard shortcuts. This page is **generated** from `package.json` by `npm run docs`; do not edit it by hand. Everything else is in the [user guide](user-guide.md) and the [README](../README.md).',
    other: '[Português](reference.pt-BR.md)',
    commands: '## Commands', commandsIntro: 'All of them are in the Command Palette under the **DBaser** category; many also appear in the connection tree and in the editor menus.',
    cCommand: 'Command', cId: 'ID',
    settings: '## Settings', settingsIntro: 'Under **Settings → Extensions → DBaser**, or in `settings.json`.',
    sKey: 'Setting', sDefault: 'Default', sDesc: 'What it does', sValues: 'Values',
    shortcuts: '## Keyboard shortcuts', shortcutsIntro: 'The editor shortcut is a VS Code keybinding you can change; the grid and diagram shortcuts live inside their pages.',
    kKey: 'Keys', kDo: 'What it does',
    files: '## File types', fileRows: [['`.dbnb`', 'DBaser notebook: SQL cells (or Mongo JavaScript / Redis commands) and Markdown cells. It stores the code and the configuration of the charts, not the outputs'], ['`.redis`', 'Redis commands: one line = one command (language id `dbaser-redis`)']],
    fKind: 'Extension', fDesc: 'What it is',
  },
  pt: {
    title: '# Referência do DBaser',
    intro: 'Comandos, configurações e atalhos de teclado. Esta página é **gerada** a partir do `package.json` por `npm run docs`; não edite à mão. O resto está no [guia do usuário](user-guide.pt-BR.md) e no [README](../README.pt-BR.md).',
    other: '[English](reference.md)',
    commands: '## Comandos', commandsIntro: 'Todos estão na Paleta de Comandos, na categoria **DBaser**; vários também aparecem na árvore de conexões e nos menus do editor.',
    cCommand: 'Comando', cId: 'ID',
    settings: '## Configurações', settingsIntro: 'Em **Configurações → Extensões → DBaser**, ou no `settings.json`.',
    sKey: 'Configuração', sDefault: 'Padrão', sDesc: 'O que faz', sValues: 'Valores',
    shortcuts: '## Atalhos de teclado', shortcutsIntro: 'O atalho do editor é uma associação de teclas do VS Code que você pode mudar; os atalhos da grade e do diagrama vivem dentro das páginas deles.',
    kKey: 'Teclas', kDo: 'O que faz',
    files: '## Tipos de arquivo', fileRows: [['`.dbnb`', 'Notebook do DBaser: células SQL (ou JavaScript do Mongo / comandos Redis) e células Markdown. Guarda o código e a configuração dos gráficos, não as saídas'], ['`.redis`', 'Comandos Redis: uma linha = um comando (id da linguagem `dbaser-redis`)']],
    fKind: 'Extensão', fDesc: 'O que é',
  },
};

function build(lang) {
  const t = T[lang];
  const c = pkg.contributes;
  const out = [t.title, '', `${t.other} · ${t.intro}`, ''];

  out.push(t.commands, '', t.commandsIntro, '', `| ${t.cCommand} | ${t.cId} |`, '|---|---|');
  for (const cmd of c.commands) out.push(`| ${esc(text(lang, cmd.title))} | ${code(cmd.command)} |`);
  out.push('');

  out.push(t.settings, '', t.settingsIntro, '', `| ${t.sKey} | ${t.sDefault} | ${t.sDesc} |`, '|---|---|---|');
  for (const [key, spec] of Object.entries(c.configuration.properties)) {
    // no VS Code `#chave#` vira um link para a configuração; aqui, só o nome dela
    let desc = text(lang, spec.description ?? spec.markdownDescription).replace(/`#([\w.]+)#`/g, '`$1`');
    if (spec.enum) {
      const names = spec.enum.map((v, i) => `${code(v === '\t' ? '\\t' : v)}${spec.enumDescriptions?.[i] ? ' ' + text(lang, spec.enumDescriptions[i]) : ''}`);
      desc += ` ${t.sValues}: ${names.join(' · ')}.`;
    }
    out.push(`| ${code(key)} | ${code(JSON.stringify(spec.default))} | ${esc(desc)} |`);
  }
  out.push('');

  out.push(t.shortcuts, '', t.shortcutsIntro, '');
  for (const [group, rows] of SHORTCUTS[lang]) {
    out.push(`**${group}**`, '', `| ${t.kKey} | ${t.kDo} |`, '|---|---|');
    for (const [k, d] of rows) out.push(`| ${esc(k)} | ${esc(d)} |`);
    out.push('');
  }

  out.push(t.files, '', `| ${t.fKind} | ${t.fDesc} |`, '|---|---|');
  for (const [k, d] of t.fileRows) out.push(`| ${k} | ${d} |`);
  out.push('');
  return out.join('\n');
}

let stale = 0;
for (const [lang, file] of [['en', 'docs/reference.md'], ['pt', 'docs/reference.pt-BR.md']]) {
  const target = join(ROOT, file);
  const next = build(lang);
  const current = existsSync(target) ? readFileSync(target, 'utf8').replace(/\r\n/g, '\n') : '';
  if (check) {
    if (current !== next) { console.error(`${file} está desatualizado: rode npm run docs`); stale++; }
  } else {
    writeFileSync(target, next);
    console.log(`escreveu ${file}`);
  }
}
if (stale) process.exit(1);
