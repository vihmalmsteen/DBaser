// A página do formulário de conexão no navegador de verdade (HTML de connectionHtml + media/connection.js|css), com os tipos e campos
// REAIS dos drivers. A "extensão" é o teste: ele manda `init`, `prefill`, `discovered`... e confere o que a página manda de volta.
// A lógica (validar, testar, gravar, cofre de segredos) é da extensão e é testada na integração; aqui é o que depende da página.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { builtinFactories } from '../../src/drivers';
import { available, launch, openForm, type Form, type S } from './harness';

const avail = available();
if (!avail.ok) console.log(`  ↷ testes do formulário no navegador pulados: ${avail.why}`);
const skip = avail.ok ? false : 'sem navegador/driver';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let browser: any;
before(async () => {
  if (avail.ok) browser = await launch(avail.exe);
});
after(async () => {
  await browser?.close();
});

const kinds = builtinFactories.map((f) => ({ kind: f.kind, label: f.label, icon: f.icon ?? 'database', fields: f.fields }));

async function withForm(fn: (f: Form) => Promise<void>, init: S = { type: 'init', mode: 'new', kinds }): Promise<void> {
  const f = await openForm(browser);
  try {
    await f.page.waitForFunction('window.__sent.length > 0'); // a página avisou que está pronta
    assert.equal((await f.sent())[0]!.type, 'ready');
    await f.send(init);
    await fn(f);
    assert.deepEqual(f.errors, [], 'a página não pode ter erros de JavaScript');
  } finally {
    await f.close();
  }
}
const text = (f: Form, sel: string) => f.page.locator(sel).first().innerText();
const visible = (f: Form, key: string) => f.page.locator(`.field[data-key="${key}"]`).isVisible();
const fill = (f: Form, key: string, v: string) => f.page.locator(`[data-key="${key}"] input, input[data-key="${key}"]`).first().fill(v);
const tile = (f: Form, label: string) => f.page.locator('.tile', { hasText: label }).first();

describe('formulário de conexão: escolher o tipo', { skip }, () => {
  it('um cartão por tipo (nomes sem a explicação entre parênteses); a pesquisa filtra; Enter com um só resultado abre', () =>
    withForm(async (f) => {
      await f.page.waitForSelector('.tile');
      const names = await f.page.locator('.tile .name').allInnerTexts();
      assert.equal(names.length, builtinFactories.length);
      assert.ok(names.includes('PostgreSQL') && names.includes('MongoDB') && names.includes('SQLite'), names.join(', '));
      assert.ok(names.every((n: string) => !n.includes('(')), 'sem parênteses nos cartões');
      await f.page.locator('#search').fill('redis');
      assert.deepEqual(await f.page.locator('.tile .name').allInnerTexts(), ['Redis']);
      await f.page.locator('#search').press('Enter');
      await f.page.waitForSelector('#save');
      assert.equal(await text(f, 'h1'), 'New connection');
      assert.equal(await text(f, '.head .sub'), 'Redis');
    }));

  it('o foco já está na pesquisa; colar uma string de conexão manda a extensão ler, em vez de filtrar', () =>
    withForm(async (f) => {
      await f.page.waitForSelector('#search');
      assert.equal(await f.page.evaluate('document.activeElement.id'), 'search');
      await f.page.locator('#search').fill('postgresql://ana:segredo@db.exemplo.com:5432/loja');
      assert.equal(await f.page.locator('.tile').count(), 0, 'uma string não é um filtro');
      assert.match(await text(f, '#hint'), /connection string/);
      await f.page.locator('#search').press('Enter');
      assert.deepEqual((await f.sent('parse')).map((m) => m.text), ['postgresql://ana:segredo@db.exemplo.com:5432/loja']);
      await f.send({ type: 'parseFailed' });
      assert.match(await text(f, '#hint'), /Could not recognize/);
    }));

  it('"Encontradas neste projeto": cartões com origem, aviso e senha fora da página; Revisar e Adicionar mandam o id; "Adicionada" desliga', () =>
    withForm(async (f) => {
      await f.page.waitForSelector('.tile');
      assert.equal(await f.page.locator('.card').count(), 0);
      await f.send({
        type: 'discovered',
        items: [
          { id: 'a1', kind: 'postgres', label: 'PostgreSQL', title: 'dev@localhost/app', detail: 'localhost:5432/app · user dev', hasPassword: true, sources: ['.env (DATABASE_URL)'], notes: [] },
          { id: 'b2', kind: 'mysql', label: 'MySQL / MariaDB', title: 'root@127.0.0.1', detail: '127.0.0.1:3306 · user root', hasPassword: true, sources: ['.env.local (MYSQL_ROOT_PASSWORD)'], notes: ['The file does not say the server: assumed localhost.'] },
        ],
      });
      assert.equal(await f.page.locator('.card').count(), 2);
      assert.match(await text(f, '.card[data-id="a1"] .detail'), /localhost:5432\/app/);
      assert.match(await text(f, '.card[data-id="a1"] .src'), /\.env \(DATABASE_URL\)/);
      assert.match(await text(f, '.card[data-id="b2"] .note'), /assumed localhost/);
      await f.page.locator('.card[data-id="a1"] button', { hasText: 'Review' }).click();
      await f.page.locator('.card[data-id="b2"] button', { hasText: 'Add' }).click();
      assert.deepEqual((await f.sent('useCandidate')).map((m) => m.id), ['a1']);
      assert.deepEqual((await f.sent('addCandidate')).map((m) => m.id), ['b2']);
      await f.send({ type: 'added', id: 'b2', name: 'root@127.0.0.1' });
      assert.equal(await f.page.locator('.card[data-id="b2"] button', { hasText: 'Added' }).isDisabled(), true);
      assert.equal(await f.page.locator('.card[data-id="b2"] button', { hasText: 'Review' }).isDisabled(), true);
      assert.equal(await f.page.locator('.card[data-id="a1"] button', { hasText: 'Add' }).isDisabled(), false);
    }));

  it('sem conexões no projeto a lista some, a não ser quando a pessoa foi lá pelo "Descobrir" (aí explica o motivo)', async () => {
    await withForm(async (f) => {
      await f.page.waitForSelector('.tile');
      await f.send({ type: 'discovered', items: [], reason: 'No .env file found in this project.' });
      assert.equal(await f.page.locator('#foundBox *').count(), 0);
    });
    await withForm(async (f) => {
      await f.page.waitForSelector('.tile');
      await f.send({ type: 'discovered', items: [], reason: 'No .env file found in this project.' });
      assert.match(await text(f, '#foundBox .hint'), /No \.env file/);
      await f.page.locator('#foundBox button', { hasText: 'Search again' }).click();
      assert.equal((await f.sent('discover')).length, 1);
    }, { type: 'init', mode: 'new', kinds, focus: 'discover' });
  });
});

describe('formulário de conexão: os campos do tipo', { skip }, () => {
  const open = async (f: Form, label: string) => {
    await f.page.waitForSelector('.tile');
    await tile(f, label).click();
    await f.page.waitForSelector('#save');
  };

  it('PostgreSQL: campos do driver com os valores padrão, obrigatórios marcados, campos do SSH escondidos até ligar o túnel', () =>
    withForm(async (f) => {
      await open(f, 'PostgreSQL');
      const keys = (await f.page.evaluate("[...document.querySelectorAll('.field[data-key]')].map((e) => e.dataset.key)")) as string[];
      const pg = builtinFactories.find((x) => x.kind === 'postgres')!;
      assert.deepEqual(keys, pg.fields.map((x) => x.key));
      assert.equal(await f.page.locator('input[data-key="host"]').inputValue(), 'localhost');
      assert.equal(await f.page.locator('input[data-key="port"]').inputValue(), '5432');
      assert.equal(await f.page.locator('input[data-key="user"]').inputValue(), 'postgres');
      assert.equal(await f.page.locator('.field[data-key="host"] .req').count(), 1);
      assert.equal(await f.page.locator('.field[data-key="password"] .req').count(), 0);
      for (const k of ['sshHost', 'sshPort', 'sshUser', 'sshAuth', 'sshKey', 'sshPassphrase', 'sshPassword']) assert.equal(await visible(f, k), false, `${k} escondido`);
      await f.page.locator('select[data-key="ssh"]').selectOption('true');
      for (const k of ['sshHost', 'sshPort', 'sshUser', 'sshAuth']) assert.equal(await visible(f, k), true, `${k} aparece`);
      const auth = await f.page.locator('select[data-key="sshAuth"]').inputValue();
      assert.equal(await visible(f, auth === 'key' ? 'sshKey' : 'sshPassword'), true, 'a credencial do modo padrão aparece');
      await f.page.locator('select[data-key="sshAuth"]').selectOption(auth === 'key' ? 'password' : 'key');
      assert.equal(await visible(f, 'sshPassword'), auth === 'key');
      assert.equal(await visible(f, 'sshKey'), auth !== 'key');
      await f.page.locator('select[data-key="ssh"]').selectOption('false');
      assert.equal(await visible(f, 'sshHost'), false);
    }));

  it('a senha é mascarada, "Mostrar" revela e "Ocultar" volta; o que foi digitado fica ao trocar de janela (a página não é recarregada)', () =>
    withForm(async (f) => {
      await open(f, 'PostgreSQL');
      const pw = f.page.locator('input[data-key="password"]');
      assert.equal(await pw.getAttribute('type'), 'password');
      await pw.fill('s3nh@-muito-longa/ç');
      const eye = f.page.locator('.field[data-key="password"] .eye');
      await eye.click();
      assert.equal(await pw.getAttribute('type'), 'text');
      assert.equal(await eye.innerText(), 'Hide');
      assert.equal(await pw.inputValue(), 's3nh@-muito-longa/ç');
      await eye.click();
      assert.equal(await pw.getAttribute('type'), 'password');
      // trocar de aba/janela: a página fica escondida e volta; nada se perde
      await f.page.evaluate("document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('blur')); window.dispatchEvent(new Event('focus'))");
      assert.equal(await pw.inputValue(), 's3nh@-muito-longa/ç');
    }));

  it('colar texto comprido nos campos funciona e vai inteiro para a extensão ao Salvar (nome, usuário, senha, banco)', () =>
    withForm(async (f) => {
      await open(f, 'PostgreSQL');
      const long = 'usuario.muito.comprido+teste@empresa-exemplo.com.br';
      const pass = 'Zq9!x#Lm2$vB8&nR4*tY7(wK1)cD5^hJ3_pF6-sG0=aE';
      const db = 'banco_de_dados_com_um_nome_bem_longo_para_testar_2026';
      await fill(f, 'host', 'servidor-interno.exemplo.com.br');
      await fill(f, 'user', long);
      await fill(f, 'password', pass);
      await fill(f, 'database', db);
      await f.page.locator('#name').fill('Produção · réplica de leitura');
      await f.page.locator('#save').click();
      const [save] = await f.sent('save');
      assert.equal(save!.kind, 'postgres');
      assert.equal(save!.name, 'Produção · réplica de leitura');
      assert.deepEqual([save!.values.host, save!.values.user, save!.values.password, save!.values.database], ['servidor-interno.exemplo.com.br', long, pass, db]);
      assert.deepEqual(save!.clear, []);
      assert.equal(await f.page.locator('#save').isDisabled(), true, 'enquanto a extensão grava, os botões ficam desligados');
      await f.send({ type: 'failed', message: 'Failed on purpose.' });
      assert.equal(await f.page.locator('#save').isDisabled(), false);
      assert.equal(await text(f, '#status'), 'Failed on purpose.');
    }));

  it('o nome é sugerido a partir dos campos até a pessoa escrever o dela (e a sugestão chega depois, sem apagar o que digitou)', () =>
    withForm(async (f) => {
      await open(f, 'PostgreSQL');
      await fill(f, 'database', 'loja');
      await f.page.waitForFunction("window.__sent.some((m) => m.type === 'suggest' && m.values.database === 'loja')");
      const last = (await f.sent('suggest')).at(-1)!;
      assert.equal(last.kind, 'postgres');
      assert.equal(last.values.database, 'loja');
      assert.equal('password' in last.values, false, 'a senha não vai nas sugestões');
      await f.send({ type: 'suggested', kind: 'postgres', name: 'postgres@localhost/loja' });
      assert.equal(await f.page.locator('#name').inputValue(), 'postgres@localhost/loja');
      await f.page.locator('#name').fill('meu nome');
      await f.send({ type: 'suggested', kind: 'postgres', name: 'outra sugestão' });
      assert.equal(await f.page.locator('#name').inputValue(), 'meu nome');
    }));

  it('erros da extensão aparecem no campo certo (e somem ao digitar nele); o formulário não perde o que foi digitado', () =>
    withForm(async (f) => {
      await open(f, 'PostgreSQL');
      await fill(f, 'user', 'ana');
      await f.page.locator('#save').click();
      await f.send({ type: 'errors', errors: { host: 'Required.', port: 'Enter a whole number.', name: 'Give the connection a name.' } });
      assert.match(await text(f, '.field[data-key="host"] .err'), /Required/);
      assert.match(await text(f, '.field[data-key="port"] .err'), /whole number/);
      assert.equal(await f.page.locator('#name.invalid').count(), 1);
      assert.match(await text(f, '#status'), /Fix the highlighted fields/);
      assert.equal(await f.page.locator('input[data-key="user"]').inputValue(), 'ana');
      assert.equal(await f.page.locator('#save').isDisabled(), false);
      await fill(f, 'host', 'db');
      assert.equal(await f.page.locator('.field[data-key="host"] .err').count(), 0);
      assert.equal(await f.page.locator('.field[data-key="port"] .err').count(), 1);
    }));

  it('Testar e Copiar string mandam o que está digitado; o resultado aparece embaixo; "com a senha" é opt-in', () =>
    withForm(async (f) => {
      await open(f, 'PostgreSQL');
      await fill(f, 'password', 'abc');
      await f.page.locator('.footer button', { hasText: 'Test' }).click();
      const [t] = await f.sent('test');
      assert.equal(t!.values.password, 'abc');
      assert.equal(await f.page.locator('.footer button', { hasText: 'Test' }).isDisabled(), true);
      assert.equal(await f.page.locator('.footer button', { hasText: 'Cancel' }).isDisabled(), false, 'dá para cancelar durante o teste');
      assert.match(await text(f, '#status'), /Testing/);
      await f.send({ type: 'testResult', ok: true, message: 'Connected · PostgreSQL 16.2.' });
      assert.equal(await text(f, '#status'), 'Connected · PostgreSQL 16.2.');
      assert.equal(await f.page.locator('#status.ok').count(), 1);
      await f.page.locator('.footer button', { hasText: 'Test' }).click();
      await f.send({ type: 'testResult', ok: false, message: 'password authentication failed' });
      assert.equal(await f.page.locator('#status.err').count(), 1);
      await f.page.locator('.footer button', { hasText: 'Copy string' }).click();
      await f.page.locator('#includePw').check();
      await f.page.locator('.footer button', { hasText: 'Copy string' }).click();
      assert.deepEqual((await f.sent('copy')).map((m) => m.includePassword), [false, true]);
      await f.send({ type: 'copyResult', ok: true, message: 'Copied (without password): postgresql://postgres@localhost' });
      assert.match(await text(f, '#status'), /^Copied/);
    }));

  it('"Importar string de conexão" manda a string; o preenchimento troca os campos, mostra o aviso e marca a senha como guardada', () =>
    withForm(async (f) => {
      await open(f, 'PostgreSQL');
      await f.page.locator('details.import summary').click();
      await f.page.locator('#importInput').fill('postgresql://ana:segredo@db.exemplo.com:6432/loja?sslmode=require');
      await f.page.locator('#importInput').press('Enter');
      assert.deepEqual((await f.sent('parse')).map((m) => m.text), ['postgresql://ana:segredo@db.exemplo.com:6432/loja?sslmode=require']);
      await f.send({ type: 'prefill', kind: 'postgres', values: { host: 'db.exemplo.com', port: '6432', user: 'ana', database: 'loja', ssl: 'require' }, secretsSet: { password: true }, keepKind: false, message: 'Filled in from the string. Check it and save.' });
      assert.equal(await f.page.locator('input[data-key="host"]').inputValue(), 'db.exemplo.com');
      assert.equal(await f.page.locator('input[data-key="port"]').inputValue(), '6432');
      assert.equal(await f.page.locator('select[data-key="ssl"]').inputValue(), 'require');
      assert.equal(await f.page.locator('input[data-key="password"]').inputValue(), '', 'a senha da string não está na página');
      assert.match((await f.page.locator('input[data-key="password"]').getAttribute('placeholder')) ?? '', /password found/);
      assert.equal(await f.page.locator('input[data-clear]').count(), 0, 'numa conexão nova não há senha guardada para remover');
      assert.match(await text(f, '#status'), /Filled in from the string/);
      await f.page.waitForFunction("window.__sent.some((m) => m.type === 'suggest')"); // o nome é sugerido
      await f.page.locator('#save').click();
      assert.equal((await f.sent('save')).at(-1)!.values.password, undefined, 'a página não manda senha que não digitou: a extensão usa a da string');
    }));

  it('SQLite: arquivo com Escolher/Criar novo/Em memória; o diálogo devolve o caminho e ele entra no campo', () =>
    withForm(async (f) => {
      await open(f, 'SQLite');
      const key = builtinFactories.find((x) => x.kind === 'sqlite')!.fields.find((x) => x.type === 'file')!.key;
      await f.page.locator(`.field[data-key="${key}"] button`, { hasText: 'Choose' }).click();
      await f.page.locator(`.field[data-key="${key}"] button`, { hasText: 'Create new' }).click();
      assert.deepEqual((await f.sent('pickFile')).map((m) => [m.kind, m.key, m.mode]), [['sqlite', key, 'open'], ['sqlite', key, 'new']]);
      await f.send({ type: 'picked', key, value: 'C:\\dados\\meu banco.db' });
      assert.equal(await f.page.locator(`input[data-key="${key}"]`).inputValue(), 'C:\\dados\\meu banco.db');
      await f.page.locator(`.field[data-key="${key}"] button`, { hasText: 'In memory' }).click();
      assert.equal(await f.page.locator(`input[data-key="${key}"]`).inputValue(), ':memory:');
      await f.page.locator('#save').click();
      assert.equal((await f.sent('save')).at(-1)!.values[key], ':memory:');
    }));

  it('"← Tipos" volta à escolha; Cancelar avisa a extensão', () =>
    withForm(async (f) => {
      await open(f, 'MongoDB');
      assert.equal(await f.page.locator('input[data-key="uri"]').getAttribute('type'), 'password', 'a string do Mongo tem senha dentro: fica mascarada');
      await f.page.locator('button', { hasText: '← Types' }).click();
      await f.page.waitForSelector('.tile');
      await tile(f, 'MongoDB').click();
      await f.page.locator('.footer button', { hasText: 'Cancel' }).click();
      assert.equal((await f.sent('cancel')).length, 1);
    }));
});

describe('formulário de conexão: editar', { skip }, () => {
  const edit = (over: S = {}): S => ({
    type: 'init', mode: 'edit', kinds, kind: 'postgres', name: 'produção', secretsSet: { password: true },
    values: { host: 'db.exemplo.com', port: '5432', user: 'ana', database: 'loja', ssl: 'prefer', ssh: 'false', allDatabases: 'false' }, ...over,
  });

  it('abre direto no formulário com os valores atuais e o nome; a senha guardada não aparece e dá para mantê-la, trocá-la ou removê-la', () =>
    withForm(async (f) => {
      await f.page.waitForSelector('#save');
      assert.equal(await text(f, 'h1'), 'Edit connection');
      assert.equal(await f.page.locator('button', { hasText: '← Types' }).count(), 0, 'editar não muda o tipo');
      assert.equal(await f.page.locator('#name').inputValue(), 'produção');
      assert.equal(await f.page.locator('input[data-key="host"]').inputValue(), 'db.exemplo.com');
      assert.equal(await f.page.locator('input[data-key="password"]').inputValue(), '');
      assert.match((await f.page.locator('input[data-key="password"]').getAttribute('placeholder')) ?? '', /saved/);
      // 1. manter: salvar sem tocar
      await f.page.locator('#save').click();
      let s = (await f.sent('save')).at(-1)!;
      assert.deepEqual([s.name, s.values.host, s.values.password, s.clear], ['produção', 'db.exemplo.com', undefined, []]);
      await f.send({ type: 'failed', message: 'x' });
      // 2. remover a guardada
      await f.page.locator('input[data-clear="password"]').check();
      await f.page.locator('#save').click();
      s = (await f.sent('save')).at(-1)!;
      assert.deepEqual(s.clear, ['password']);
      await f.send({ type: 'failed', message: 'x' });
      // 3. trocar
      await fill(f, 'password', 'nova');
      await f.page.locator('input[data-clear="password"]').uncheck();
      await f.page.locator('#save').click();
      s = (await f.sent('save')).at(-1)!;
      assert.deepEqual([s.values.password, s.clear], ['nova', []]);
    }, edit()));

  it('o nome não é "sugerido" por cima ao editar; campos em branco vão em branco (a extensão remove o opcional)', () =>
    withForm(async (f) => {
      await f.page.waitForSelector('#save');
      await fill(f, 'host', 'outro.exemplo.com');
      await fill(f, 'database', '');
      await f.page.waitForTimeout(500);
      assert.equal((await f.sent('suggest')).length, 0);
      assert.equal(await f.page.locator('#name').inputValue(), 'produção');
      await f.page.locator('#save').click();
      const s = (await f.sent('save')).at(-1)!;
      assert.deepEqual([s.values.host, s.values.database], ['outro.exemplo.com', '']);
    }, edit()));

  it('colar uma string ao editar mantém o nome e o que não vem na string (túnel SSH, por exemplo); a senha da string troca a digitada', () =>
    withForm(async (f) => {
      await f.page.waitForSelector('#save');
      await f.page.locator('select[data-key="ssh"]').selectOption('true');
      await fill(f, 'sshHost', 'bastion.exemplo.com');
      await fill(f, 'password', 'digitada-antes');
      await f.page.locator('details.import summary').click();
      await f.page.locator('#importInput').fill('postgresql://bia:nova@db2.exemplo.com:5433/outro');
      await f.page.locator('button', { hasText: 'Fill in' }).click();
      assert.equal((await f.sent('parse')).at(-1)!.keepKind, true);
      await f.send({ type: 'prefill', kind: 'postgres', values: { host: 'db2.exemplo.com', port: '5433', user: 'bia', database: 'outro' }, secretsSet: { password: true }, keepKind: true, message: 'Filled in.' });
      assert.equal(await f.page.locator('#name').inputValue(), 'produção');
      assert.equal(await f.page.locator('input[data-key="host"]').inputValue(), 'db2.exemplo.com');
      assert.equal(await f.page.locator('select[data-key="ssh"]').inputValue(), 'true');
      assert.equal(await f.page.locator('input[data-key="sshHost"]').inputValue(), 'bastion.exemplo.com');
      assert.equal(await f.page.locator('input[data-key="password"]').inputValue(), '', 'a senha digitada antes sai: vale a da string');
      assert.equal(await text(f, 'h1'), 'Edit connection');
    }, edit()));
});
