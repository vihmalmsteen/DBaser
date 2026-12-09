import type { FieldSpec } from './types';

/** O campo vale (deve ser perguntado/usado) dado o que já foi respondido? Campos sem `when` valem sempre. */
export function fieldApplies(field: FieldSpec, options: Record<string, string | string[] | undefined>): boolean {
  if (!field.when) return true;
  const v = options[field.when.key];
  return v === field.when.equals;
}

/**
 * Como `fieldApplies`, mas olhando também de quem o campo depende: a chave do SSH só vale no modo "chave", e esse modo só vale com o túnel
 * ligado. Sem isso, o modo padrão ("chave") faria o campo da chave contar mesmo com o túnel desligado.
 */
export function fieldAppliesIn(fields: readonly FieldSpec[], field: FieldSpec, options: Record<string, string | string[] | undefined>): boolean {
  const seen = new Set<string>();
  for (let f: FieldSpec | undefined = field; f?.when; ) {
    if (seen.has(f.key)) return false; // dependência circular: não vale
    seen.add(f.key);
    if (options[f.when.key] !== f.when.equals) return false;
    const parent: FieldSpec | undefined = fields.find((x) => x.key === f!.when!.key);
    f = parent;
  }
  return true;
}
