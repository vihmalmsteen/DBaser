/** A lógica das tabelas dinâmicas (media/pivotlogic.js), a mesma na tela e aqui: só a parte que confere o que vai para o arquivo. */
declare module '*/pivotlogic.js' {
  export function parseMeasures(raw: unknown): import('./charts').PivotMeasure[] | undefined;
}
