import { basename } from 'node:path';
import { fieldAppliesIn } from './fields';
import { t } from './i18n';
import type { ConnectionConfig, DriverFactory, FieldSpec } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// O formulário de conexão em lógica pura: dos valores digitados (todos os campos do driver) sai o que vai para a configuração
// (`options`) e o que vai para o cofre de segredos (`secrets`), com as regras de sempre: opcional em branco não é gravado, campo que
// não vale (túnel SSH desligado) é descartado, senha em branco ao editar = manter a guardada. Sem `vscode`: roda nos testes.
// ---------------------------------------------------------------------------------------------------------------------

export type FormValue = string | string[];
export type FormValues = Record<string, FormValue | undefined>;

export interface ExistingConnection {
  /** Quais segredos já estão no cofre (os valores não saem de lá). */
  secretKeys: string[];
}

export interface Draft {
  ok: boolean;
  options: ConnectionConfig['options'];
  /** Só o que foi digitado agora (segredo em branco não aparece aqui). */
  secrets: Record<string, string>;
  /** Segredos guardados que a pessoa pediu para apagar. */
  clearSecrets: string[];
  /** Mensagem por campo (`key` → texto), ou vazio. */
  errors: Record<string, string>;
}

export const isSecret = (f: FieldSpec): boolean => f.secret === true || f.type === 'password';

const asString = (v: FormValue | undefined): string => (Array.isArray(v) ? (v[0] ?? '') : v ?? '');

/** Os valores com que o formulário abre: o atual (edição) ou o padrão do campo. Segredos nunca vêm daqui. */
export function initialValues(factory: DriverFactory, current?: ConnectionConfig['options']): Record<string, FormValue> {
  const out: Record<string, FormValue> = {};
  for (const f of factory.fields) {
    if (isSecret(f)) continue;
    const have = current?.[f.key];
    if (have !== undefined) out[f.key] = have;
    else if (f.type === 'files') out[f.key] = [];
    else if (f.default !== undefined) out[f.key] = f.default;
  }
  return out;
}

/**
 * Valida e separa o que foi digitado. `existing` só na edição: com ele, senha em branco mantém a guardada (e deixa de ser obrigatória).
 * Campo que não vale agora (`when` não bate) sai de `options`, mesmo que o valor antigo ainda esteja na conexão.
 */
export function buildDraft(factory: DriverFactory, values: FormValues, existing?: ExistingConnection, clear: string[] = []): Draft {
  const options: ConnectionConfig['options'] = {};
  const secrets: Record<string, string> = {};
  const errors: Record<string, string> = {};
  const clearSecrets: string[] = [];
  /** O que vale em cada campo agora (digitado, senão o padrão): é o que decide se um campo condicional aparece. */
  const effective: Record<string, string | string[] | undefined> = {};
  for (const f of factory.fields) {
    const typed = values[f.key];
    // o padrão só vale para o campo que nem foi enviado; um campo enviado em branco é em branco (a pessoa apagou de propósito)
    effective[f.key] = f.type === 'files' ? (Array.isArray(typed) ? typed : []) : isSecret(f) ? undefined : typed === undefined || (f.type === 'choice' && asString(typed).trim() === '') ? f.default : asString(typed).trim();
  }

  for (const f of factory.fields) {
    if (!fieldAppliesIn(factory.fields, f, effective)) continue; // ex.: campos do SSH quando o túnel está desligado
    const typed = values[f.key];

    if (isSecret(f)) {
      const text = asString(typed);
      const kept = existing?.secretKeys.includes(f.key) === true;
      if (text !== '') secrets[f.key] = text;
      else if (clear.includes(f.key) && kept) clearSecrets.push(f.key);
      else if (f.required && !kept) errors[f.key] = t('Required.');
      continue;
    }

    if (f.type === 'files') {
      const list = (Array.isArray(typed) ? typed : []).map((p) => p.trim()).filter(Boolean);
      if (list.length > 0) options[f.key] = list;
      else if (f.required) errors[f.key] = t('Choose at least one file.');
      continue;
    }

    const text = typed === undefined || (f.type === 'choice' && asString(typed).trim() === '') ? f.default ?? '' : asString(typed).trim();
    if (f.type === 'choice') {
      if (text && !(f.choices ?? []).some((c) => c.value === text)) errors[f.key] = t('Invalid value.');
      else if (text) options[f.key] = text;
      continue;
    }
    if (text === '') {
      if (f.required) errors[f.key] = t('Required.');
      continue; // opcional em branco: não é gravado
    }
    if (f.type === 'number' && !/^\d+$/.test(text)) {
      errors[f.key] = t('Enter a whole number.');
      continue;
    }
    options[f.key] = text;
  }
  return { ok: Object.keys(errors).length === 0, options, secrets, clearSecrets, errors };
}

/** O nome que o formulário sugere para a conexão (`PostgreSQL · servidor/banco`, o nome do arquivo...). */
export function suggestName(factoryLabel: string, options: ConnectionConfig['options']): string {
  const files = options.files;
  if (Array.isArray(files) && files.length > 0) {
    const first = basename(files[0]!);
    return files.length === 1 ? first : `${first} +${files.length - 1}`;
  }
  const short = factoryLabel.replace(/\s*\(.*\)$/, '');
  const path = options.path;
  if (typeof path === 'string' && path) return path === ':memory:' ? t('{0} (memory)', short) : basename(path);
  const host = options.host;
  if (typeof host === 'string' && host) {
    const db = typeof options.database === 'string' && options.database ? `/${options.database}` : '';
    return `${short} · ${host}${db}`;
  }
  return short;
}
