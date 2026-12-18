<!-- This is a Kanban Board file created with MD Kanban extension -->
<!-- GitHub: https://github.com/jebakumarj/md-kanban -->
<!-- VS Code Extension: Search "MD Kanban" in the extension store (ID: jeddak.md-kanban) -->

# DBaser Board

## BACKLOG

#### Observabilidade de registros de FKs
<!-- id: task-1797568522615-8 -->
Assim como há observabilidade da PK correlacionada de uma FK tabela resultante, trazendo o registro, poderia ter, também a possibilidade de clicar na PK da tabela resultante e trazer os registros correlacionados, as FKs de outra tabela (tanto das tabelas de exploração, resultantes de .sql e de notebooks).
Tags: `consultas` `notebooks` `exploracao`

#### Criação de gráficos nos notebooks
<!-- id: task-1797568856949-15 -->
Graficos interativos com base nos resultados tabulados. Algumas opçoes relevantes como:
- barras
- disperçao
- linha
- KPI
- Rosca
- Sankey (talvez)
Algo como "criar grafico", selecionar tipo e inserir as colunas nos campos.
Imagino que nao seria necessario muitas configuraçoes dos graficos (excluindo sankey). Pois, ordenaçao, agrupamento, agregaçoes ficariam a cargo da consulta (bastaria renderizar em, talvez, plotly, o a tabela.coluna retornada).
Tags: `graficos` `notebooks`

#### dashboard
<!-- id: task-1797569213043-104 -->
Feature de dashboard estilo canvas, acrescentando os graficos criados nos notebooks. Poderia ficar atrelado ao notebook, sendo iniciado/criado/aberto/deletado dentro do notebook respectivo.
Adicionando cards de KPIs, os graficos e tabelas gerados no notebook, alem de caixas de texto markdown.
Possibilidade de export pdf ou html.
Tags: `dashboard` `notebooks`

## TODO

#### Suporte a exports para parquet, csv e xlsx
<!-- id: task-1797568420165-0 -->
Nos pipelines dos notebooks, somente bancos sql sao permitidos em nodes de exportaçao.
Tags: `pipelines`

#### Layout de conexoes
<!-- id: task-1797568481662-3 -->
Possibilidade de organizar as conexões (reordená-las, adicioná-las a grupos de pastas).
Tags: `conexoes`

## REVIEW

## DONE
