# DBaser reference

[Português](reference.pt-BR.md) · Commands, settings and keyboard shortcuts. This page is **generated** from `package.json` by `npm run docs`; do not edit it by hand. Everything else is in the [user guide](user-guide.md) and the [README](../README.md).

## Commands

All of them are in the Command Palette under the **DBaser** category; many also appear in the connection tree and in the editor menus.

| Command | ID |
|---|---|
| New Connection | `dbaser.addConnection` |
| New Folder | `dbaser.newFolder` |
| New Connection Here | `dbaser.addConnectionHere` |
| Rename Folder | `dbaser.renameFolder` |
| Delete Folder | `dbaser.deleteFolder` |
| Move to Folder… | `dbaser.moveToFolder` |
| Move Up | `dbaser.moveUp` |
| Move Down | `dbaser.moveDown` |
| Refresh | `dbaser.refresh` |
| Refresh Connection | `dbaser.refreshConnection` |
| Edit Connection | `dbaser.editConnection` |
| Copy Connection String | `dbaser.copyConnectionString` |
| Discover Connections (.env files) | `dbaser.discoverConnections` |
| Remove Connection | `dbaser.removeConnection` |
| Connect | `dbaser.connect` |
| Disconnect | `dbaser.disconnect` |
| New SQL Query | `dbaser.newQuery` |
| Choose This Editor's Connection | `dbaser.selectConnection` |
| Run Query | `dbaser.runQuery` |
| Explain Execution Plan | `dbaser.explainQuery` |
| Explain with ANALYZE (runs the query) | `dbaser.explainAnalyze` |
| Cancel Query | `dbaser.cancelQuery` |
| Open Data | `dbaser.openTable` |
| Preview in Panel | `dbaser.previewTable` |
| Show Definition | `dbaser.showDefinition` |
| Copy Name | `dbaser.copyName` |
| Export Result | `dbaser.exportResults` |
| Query History | `dbaser.showHistory` |
| Forget Trusted SSH Servers | `dbaser.forgetSshHosts` |
| Select to Compare Data | `dbaser.compareSelect` |
| Compare Data with the Selected One | `dbaser.compareWith` |
| Clear the Table Chosen for Comparison | `dbaser.compareClear` |
| New Notebook | `dbaser.newNotebook` |
| Rename Notebook Node | `dbaser.notebook.renameNode` |
| Choose the Node of the Notebook Cell | `dbaser.notebook.pickNode` |
| Choose Where the Notebook Cell Runs | `dbaser.notebook.setCellConnection` |
| Select Python Interpreter | `dbaser.notebook.selectPython` |
| Restart Notebook Python | `dbaser.notebook.restartPython` |
| Add Write Cell (Table or File) | `dbaser.notebook.addWriteCell` |
| New Dashboard… | `dbaser.dashboard.new` |
| Add Cell to a Dashboard… | `dbaser.dashboard.addCell` |
| Export Dashboard to HTML… | `dbaser.dashboard.export` |
| Open Dashboard as Text | `dbaser.dashboard.openAsText` |
| Refresh Pipeline Objects | `dbaser.pipelineObjects.refresh` |
| Delete Tables Without a Cell | `dbaser.pipelineObjects.dropOrphans` |
| Open | `dbaser.pipelineObjects.open` |
| Rename | `dbaser.pipelineObjects.rename` |
| Delete | `dbaser.pipelineObjects.delete` |
| Go to Cell | `dbaser.pipelineObjects.goToCell` |
| Copy Name | `dbaser.pipelineObjects.copyName` |
| Show Notebook Pipeline Graph | `dbaser.notebook.showPipeline` |
| Open with DBaser | `dbaser.openFile` |
| Choose Sheet… | `dbaser.chooseSheet` |
| ER Diagram | `dbaser.openDiagram` |
| Dump Database… | `dbaser.dump` |
| Clear Query History | `dbaser.clearHistory` |
| MCP Server… | `dbaser.mcp.menu` |
| Turn On the MCP Server | `dbaser.mcp.turnOn` |
| Turn Off the MCP Server | `dbaser.mcp.turnOff` |
| Choose MCP Connections | `dbaser.mcp.chooseConnections` |
| Turn On Auto Mode (Runs Without Asking) | `dbaser.mcp.autoOn` |
| Turn Off Auto Mode (Ask Before Writing) | `dbaser.mcp.autoOff` |
| Copy MCP Server Address | `dbaser.mcp.copyAddress` |
| Connect Claude Code to the MCP Server | `dbaser.mcp.setupClaudeCode` |
| Connect Codex to the MCP Server | `dbaser.mcp.setupCodex` |
| Generate a New MCP Token | `dbaser.mcp.rotateToken` |
| Show MCP Log | `dbaser.mcp.showLog` |

## Settings

Under **Settings → Extensions → DBaser**, or in `settings.json`.

| Setting | Default | What it does |
|---|---|---|
| `dbaser.connections` | `[]` | Your connections, as the DBaser view shows them (it writes this list; you can edit it too). Only the user settings count, never a workspace's. Passwords are **not** here: `secretStorage` only names the ones kept in the secret storage of VS Code, which does not leave the computer. With Settings Sync the connections reach your other computers, and each one asks for the password the first time. To keep them out of the sync, add `dbaser.connections` to `settingsSync.ignoredSettings`. |
| `dbaser.connectionFolders` | `[]` | The folders of the connection tree. Only the user settings count. |
| `dbaser.maxRows` | `200` | Maximum number of rows a query returns (the rest is discarded and the result is marked as truncated, "200+"). 0 = all rows, up to dbaser.allRowsLimit. The grid's "Limit" button changes this value and reruns the query. |
| `dbaser.previewRows` | `200` | Rows per page in the data tab and in table previews. 0 = all rows on a single page, up to dbaser.allRowsLimit. The tab's "Per page" button changes this value. |
| `dbaser.allRowsLimit` | `100000000` | Row cap when "All rows" is chosen (query or data tab): they all stay in the memory of VS Code and of the grid, so a huge table cannot come in whole by accident. |
| `dbaser.notebookRows` | `200` | Rows in the plain-text and HTML copies of a notebook cell output (the interactive grid shows every row fetched, up to the dbaser.maxRows limit). |
| `dbaser.notebookPageSize` | `10` | Rows per page in the result grid of notebook outputs (0 = no pages, scroll instead). The pages go over the rows already fetched (the Limit button says how many); sorting and finding cover all of them. Changed from the grid's page-size button too. |
| `dbaser.pipeline.maxRows` | `1000000` | Notebooks as pipelines: the most rows a node keeps for the other cells (a query on a connection that another cell uses, dbaser.sql() in Python, a table read by Python without pyarrow). A cut result is flagged in the cell output. |
| `dbaser.pipeline.showStandaloneNodes` | `true` | Pipeline graph: also draw the cells that use no other cell and that no other cell uses (DDL, one-off queries). Also toggled by the "Standalone nodes" checkbox of the graph. |
| `dbaser.python.path` | `""` | Python interpreter for the notebook Python cells. The Select Python Interpreter button of the notebook fills it in. Empty: the one selected in the Python extension, then py/python (Windows) or python3/python on the PATH. With pandas installed, tables arrive as DataFrames; with pyarrow too, they travel as Parquet (faster, exact types). |
| `dbaser.ddl.triggers` | `true` | ER diagram DDL: includes the tables' triggers (in PostgreSQL, also the functions they call). |
| `dbaser.ddl.permissions` | `true` | ER diagram DDL: includes owner, GRANT/DENY and row-level security policies, in a section at the end that can be removed (the script stops if the user/role does not exist at the destination). |
| `dbaser.erdMaxTables` | `300` | Maximum number of tables in the ER diagram (the most connected ones by relations are kept; the rest is cut with a warning). |
| `dbaser.compareMaxRows` | `200000` | Maximum rows read from each side when comparing the data of two tables (both are loaded into memory). |
| `dbaser.exportMaxRows` | `1000000` | Maximum rows when exporting "all rows" of a table (the rest is discarded and a warning appears). |
| `dbaser.csv.delimiter` | `","` | Field separator when exporting CSV. Values: `,` comma · `;` semicolon (Excel in Portuguese and other locales opens it directly) · `\t` tab. |
| `dbaser.csv.bom` | `true` | Marks the exported CSV as UTF-8 (BOM), so that Excel shows accented characters correctly. Turn it off if another program does not accept the mark. |
| `dbaser.dashboard.refreshOnOpen` | `true` | Runs the queries of a dashboard when it is opened. Turned off, it opens empty and waits for the Refresh button. |
| `dbaser.dashboard.allowWithoutAsking` | `false` | Runs the cells of dashboards that need permission (Python, files of this computer, web addresses, functions that may write) without asking. It applies to every dashboard you open, including the ones that come from other people: turn it on only if you trust all of them. Commands that write to a database or to a file still never run on a dashboard. |
| `dbaser.map.streets` | `false` | Allows a street background in the maps of notebooks and dashboards. The images come from the server in `dbaser.map.tileServer`, which sees the area you look at and your network address, and never your data. While this is off, maps use only the outlines that come with DBaser and nothing is asked of the internet. |
| `dbaser.map.tileServer` | `"https://tile.openstreetmap.org/{z}/{x}/{y}.png"` | Address of the server of street images, with `{z}`, `{x}` and `{y}`. The default is the public server of OpenStreetMap, meant for light use: for heavy use, enter your own server or a contracted one. |
| `dbaser.map.tileAttribution` | `"© OpenStreetMap contributors"` | Credit shown on maps with a street background. Map servers require it: change it together with `dbaser.map.tileServer`. |
| `dbaser.keepUnsavedQueries` | `true` | Keeps a copy of untitled queries (not yet saved to a file) and recovers them after reloading the window or reopening VS Code, even where VS Code does not keep unsaved files (the extension development window, or with files.hotExit turned off). The copy goes away when the tab is closed or the query is saved. |
| `dbaser.autocomplete.enabled` | `true` | Autocomplete in SQL files, in notebook cells and in the MongoDB and Redis editors (while typing and with `Ctrl+Space`): names from the database, functions, keywords and types, with their documentation. In the Python cells: what the other cells imported and defined. |
| `dbaser.parameterInfo.enabled` | `true` | Parameter Info in SQL files and notebook cells (when typing `(` or `,` and with `Ctrl+Shift+Space`): the signature of the function around the cursor, with the current parameter highlighted. |
| `dbaser.format.enabled` | `true` | SQL formatter for SQL files and notebook cells: **Format Document** (`Shift+Alt+F`), **Format Selection** and, if `editor.formatOnSave` is on, when saving. It only changes spaces, line breaks and the case of keywords; the indentation is the editor's. |
| `dbaser.format.keywordCase` | `"upper"` | How the formatter writes keywords and data types (`SELECT`, `VARCHAR`). Names of tables, columns and aliases stay as you wrote them. Values: `upper` Uppercase · `lower` Lowercase · `preserve` As written. |
| `dbaser.format.functionCase` | `"preserve"` | How the formatter writes the names of built-in functions (`COUNT`, `COALESCE`). Values: `upper` Uppercase · `lower` Lowercase · `preserve` As written. |
| `dbaser.format.lineWidth` | `80` | The width the formatter tries to keep: what fits in it stays on one line, and what does not is broken into one item per line. |
| `dbaser.historyLimit` | `500` | How many queries the history keeps (the oldest are discarded). |
| `dbaser.mcp.enabled` | `false` | Runs the DBaser MCP server (only on 127.0.0.1, with a token), so AI agents such as Claude Code, Codex and Copilot can use the connections you share with "DBaser: Choose MCP Connections". Reads run right away; anything that may write waits for your approval, except where you turn on auto mode. |
| `dbaser.mcp.port` | `47317` | Port of the MCP server (on 127.0.0.1). After changing it, connect Claude Code and Codex again ("DBaser: MCP Server…"); Copilot picks it up by itself. |
| `dbaser.mcp.maxRows` | `500` | Maximum rows the MCP server returns per command to an AI agent (the agent may ask for fewer). |

## Keyboard shortcuts

The editor shortcut is a VS Code keybinding you can change; the grid and diagram shortcuts live inside their pages.

**Query editors**

| Keys | What it does |
|---|---|
| Ctrl+Enter (Cmd+Enter) | Run the selection, or the command under the cursor. Inside a notebook cell it runs the cell, and the grid opens below it |

**Grid — editing**

| Keys | What it does |
|---|---|
| Double-click · Enter · F2 · just typing | Edit the selected cell (double-click puts the cursor where you clicked) |
| Enter / Tab · Esc | Confirm · cancel the edit |
| Shift+Enter | New line inside a value being edited |
| Delete | Set the cell (or the whole selected range) to NULL |
| Ctrl+S | Save the pending changes (data tab and editable results) |

**Grid — selecting, copying and searching**

| Keys | What it does |
|---|---|
| Shift+click · Shift+arrows · Ctrl+A | Extend the selection · select everything |
| Ctrl+C | Copy the selection as tab-separated text (pastes into a spreadsheet) |
| Ctrl+F | Find in the loaded cells (Enter / Shift+Enter: next / previous, Esc: close) |
| Alt+Enter | Open the value panel (the whole row; the selected cell in full, formatted JSON) |
| Header click · Shift+click | Sort · add a column to the sort |

**Grid — foreign keys**

| Keys | What it does |
|---|---|
| Alt+F12 | Peek at the record the foreign key points to |
| Ctrl+click on the icon | Open the referenced table, filtered to that record, in a tab |
| Esc | Close the deepest peek panel |

**ER diagram**

| Keys | What it does |
|---|---|
| Mouse wheel · drag the background | Zoom · pan |
| Click · Ctrl/Shift+click · Esc | Highlight what is connected · add to the selection · clear |
| Double-click on a table | Open its data tab |
| F | Focus on the neighborhood of the selection |

## File types

| Extension | What it is |
|---|---|
| `.dbnb` | DBaser notebook: SQL cells (or Mongo JavaScript / Redis commands) and Markdown cells. It stores the code and the configuration of the charts, not the outputs |
| `.redis` | Redis commands: one line = one command (language id `dbaser-redis`) |
