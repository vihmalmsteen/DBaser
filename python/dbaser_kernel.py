"""DBaser: o processo Python das células de notebook (.dbnb).

Conversa com a extensão por JSON, uma mensagem por linha: os pedidos chegam pela entrada padrão e as respostas saem pela saída
padrão ORIGINAL, guardada antes de qualquer coisa. Depois disso, o que o código da célula (ou uma biblioteca em C) escrever no
stdout/stderr vira saída da célula, sem nunca misturar com o protocolo.

Só usa a biblioteca padrão. Com pandas instalado, as tabelas viram DataFrame; com pyarrow também, trafegam em Parquet (rápido,
com os tipos certos). Sem pandas, viram `dbaser.Table` (colunas + linhas).

Mensagens da extensão:  execute {id, code, name, nodes: {nó: versão}, fresh: [nó]} · reply {id, result | error} · interrupt · shutdown
Mensagens para ela:     hello · stream {id, name, text} · display {id, data: {mime: texto}} · rpc {id, method, params}
                        done {id, ok, table?, error?: {name, message, traceback}}
"""

import ast
import base64
import builtins
import datetime
import decimal
import importlib.util
import inspect
import io
import itertools
import json
import linecache
import math
import os
import queue
import re
import sys
import threading
import time
import traceback
import types
import uuid
import _thread

# --- O canal com a extensão: duplicado ANTES de redirecionar stdout/stdin --------------------------------------------------
_proto_out = os.fdopen(os.dup(1), "w", encoding="utf-8", newline="\n")
_proto_in = os.fdopen(os.dup(0), "r", encoding="utf-8", newline="\n")
os.dup2(2, 1)  # print de código nativo (C) vai para o stderr: aparece na célula, não corrompe o protocolo
_devnull = os.open(os.devnull, os.O_RDONLY)
os.dup2(_devnull, 0)

_send_lock = threading.Lock()


def _send(msg):
    line = json.dumps(msg, ensure_ascii=False, allow_nan=False, default=str)
    with _send_lock:
        _proto_out.write(line + "\n")
        _proto_out.flush()


_TMP = os.environ.get("DBASER_TMP") or os.getcwd()
_CAPS = {
    "pandas": importlib.util.find_spec("pandas") is not None,
    "pyarrow": importlib.util.find_spec("pyarrow") is not None,
}

_current = None  # id da execução em andamento
_executing = threading.Event()


# --- stdout/stderr da célula ----------------------------------------------------------------------------------------------
class _Stream(io.TextIOBase):
    """Junta o que é escrito e manda em lotes (a cada 100 ms, ou antes de qualquer outra mensagem)."""

    def __init__(self, name):
        super().__init__()
        self._name = name
        self._buf = []
        self._lock = threading.Lock()

    @property
    def encoding(self):
        return "utf-8"

    @property
    def name(self):
        return "<" + self._name + ">"

    def writable(self):
        return True

    def isatty(self):
        return False

    def write(self, s):
        if not isinstance(s, str):
            raise TypeError("write() argument must be str, not " + type(s).__name__)
        if s:
            with self._lock:
                self._buf.append(s)
        return len(s)

    def flush(self):
        pass

    def drain(self):
        with self._lock:
            text = "".join(self._buf)
            self._buf = []
        if text and _current is not None:
            _send({"type": "stream", "id": _current, "name": self._name, "text": text})


class _NoInput(io.TextIOBase):
    def readable(self):
        return True

    def read(self, *args):
        raise RuntimeError("input() is not supported in DBaser notebooks")

    readline = read


_stdout = _Stream("stdout")
_stderr = _Stream("stderr")
sys.stdout = _stdout
sys.stderr = _stderr
sys.stdin = _NoInput()


def _flush_streams():
    _stdout.drain()
    _stderr.drain()


def _flusher():
    while True:
        time.sleep(0.1)
        try:
            _flush_streams()
        except Exception:
            pass


# --- Pedidos à extensão (rpc) ---------------------------------------------------------------------------------------------
_pending = {}
_seq = itertools.count(1)


class DbaserError(Exception):
    """Erro devolvido pela extensão (consulta que falhou, nó que não existe...)."""


def _rpc(method, **params):
    _flush_streams()
    rid = "r%d" % next(_seq)
    box = queue.Queue(1)
    _pending[rid] = box
    try:
        _send({"type": "rpc", "id": rid, "method": method, "params": params})
        while True:
            try:
                msg = box.get(timeout=0.1)  # espera em pedaços: um "interromper" consegue entrar
                break
            except queue.Empty:
                continue
    finally:
        _pending.pop(rid, None)
    if "error" in msg:
        raise DbaserError(msg["error"])
    return msg.get("result")


# --- Tabelas: de/para o formato da extensão --------------------------------------------------------------------------------
def _unique(names):
    used, out = set(), []
    for n in names:
        base = str(n) if str(n) else "column"
        name, k = base, 2
        while name.lower() in used:
            name, k = "%s_%d" % (base, k), k + 1
        used.add(name.lower())
        out.append(name)
    return out


_TEMPORAL = ("date", "time", "timestamp", "datetime", "datetime2", "smalldatetime", "datetimeoffset", "timestamptz")


def _is_temporal(sql_type):
    t = (sql_type or "").strip().lower()
    return t.startswith(_TEMPORAL) and not t.startswith("time ") and t not in ("time", "timetz", "time with time zone")


class Table:
    """Tabela simples, para quando não há pandas: `columns` (nomes) e `rows` (tuplas). Iterar dá um dict por linha."""

    def __init__(self, columns, rows, types=None):
        self.columns = list(columns)
        self.rows = [tuple(r) for r in rows]
        self.types = list(types) if types else [None] * len(self.columns)

    @classmethod
    def from_dicts(cls, items):
        cols = []
        for item in items:
            for k in item:
                if k not in cols:
                    cols.append(k)
        return cls([str(c) for c in cols], [[item.get(c) for c in cols] for item in items])

    def __len__(self):
        return len(self.rows)

    def __iter__(self):
        for r in self.rows:
            yield dict(zip(self.columns, r))

    def __getitem__(self, key):
        if isinstance(key, str):
            i = self.columns.index(key)
            return [r[i] for r in self.rows]
        return dict(zip(self.columns, self.rows[key]))

    @property
    def shape(self):
        return (len(self.rows), len(self.columns))

    def to_dicts(self):
        return list(self)

    def __repr__(self):
        shown = [[("NULL" if v is None else str(v)) for v in r] for r in self.rows[:10]]
        widths = [min(30, max([len(c)] + [len(r[i]) for r in shown])) for i, c in enumerate(self.columns)]
        line = lambda cells: "  ".join(str(c)[:w].ljust(w) for c, w in zip(cells, widths))
        out = [line(self.columns)] + [line(r) for r in shown]
        if len(self.rows) > 10:
            out.append("... (%d rows)" % len(self.rows))
        return "\n".join(out)

    def _repr_html_(self):
        esc = lambda v: ("NULL" if v is None else str(v)).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        head = "".join("<th>%s</th>" % esc(c) for c in self.columns)
        body = "".join("<tr>%s</tr>" % "".join("<td>%s</td>" % esc(v) for v in r) for r in self.rows[:50])
        more = "<p>%d rows</p>" % len(self.rows) if len(self.rows) > 50 else ""
        return "<table><thead><tr>%s</tr></thead><tbody>%s</tbody></table>%s" % (head, body, more)


def _convert_plain(family, sql_type):
    """Conversão de um valor que chegou em JSON (inteiros grandes e decimais chegam como texto)."""
    if family == "int":
        return lambda v: int(v) if isinstance(v, str) else v
    if family == "decimal":
        return lambda v: decimal.Decimal(v) if isinstance(v, (str, int, float)) and not isinstance(v, bool) else v
    if family == "float":
        return lambda v: float(v) if isinstance(v, str) else v
    return lambda v: v


def _from_payload(p):
    """O que a extensão manda (`table`/`sql`) vira DataFrame (com pandas) ou Table."""
    if p is None:
        return None
    if p.get("format") == "parquet":
        import pandas as pd

        try:
            return pd.read_parquet(p["path"])
        finally:
            try:
                os.remove(p["path"])
            except OSError:
                pass
    cols = p.get("columns") or []
    if not cols:
        return None
    names = _unique([c.get("name", "") for c in cols])
    rows = p.get("rows") or []
    if _CAPS["pandas"]:
        import pandas as pd

        df = pd.DataFrame(rows, columns=names)
        for c, name in zip(cols, names):
            fam, typ = c.get("family"), c.get("type", "")
            try:
                if fam == "int":
                    df[name] = pd.to_numeric(df[name]).astype("Int64")
                elif fam in ("decimal", "float"):
                    df[name] = pd.to_numeric(df[name])
                elif fam == "bool":
                    df[name] = df[name].astype("boolean")
                elif _is_temporal(typ):
                    df[name] = pd.to_datetime(df[name])
            except Exception:
                pass  # fica como veio (texto): melhor que perder o valor
        return df
    conv = [_convert_plain(c.get("family"), c.get("type")) for c in cols]
    return Table(names, [[None if v is None else conv[i](v) for i, v in enumerate(r)] for r in rows], [c.get("type") for c in cols])


def _json_value(v):
    if v is None:
        return None
    if isinstance(v, bool):
        return v
    if hasattr(v, "item") and not isinstance(v, (str, bytes)):
        try:
            v = v.item()  # escalares do numpy
        except Exception:
            pass
    if isinstance(v, bool):
        return v
    if isinstance(v, int):
        return v if abs(v) <= 2**53 else str(v)
    if isinstance(v, float):
        if math.isnan(v):
            return None
        return v if math.isfinite(v) else ("inf" if v > 0 else "-inf")
    if isinstance(v, str):
        return v
    if isinstance(v, datetime.datetime):
        return v.isoformat(sep=" ")
    if isinstance(v, (datetime.date, datetime.time)):
        return v.isoformat()
    if isinstance(v, decimal.Decimal):
        return None if v.is_nan() else str(v)
    if isinstance(v, (bytes, bytearray, memoryview)):
        return bytes(v).hex()
    if isinstance(v, (dict, list, tuple)):
        return json.dumps(v, default=str, ensure_ascii=False)
    try:
        import pandas as pd

        if v is pd.NaT or v is pd.NA:
            return None
        if isinstance(v, pd.Timestamp):
            return v.isoformat(sep=" ")
    except Exception:
        pass
    return str(v)


def _plain_type(values):
    kinds = set()
    for v in values:
        if v is None:
            continue
        if isinstance(v, bool):
            kinds.add("BOOLEAN")
        elif isinstance(v, int):
            kinds.add("BIGINT")
        elif isinstance(v, float):
            kinds.add("DOUBLE")
        elif isinstance(v, decimal.Decimal):
            kinds.add("DECIMAL(38,10)")
        elif isinstance(v, datetime.datetime):
            kinds.add("TIMESTAMP")
        elif isinstance(v, datetime.date):
            kinds.add("DATE")
        else:
            kinds.add("VARCHAR")
    if kinds == {"BIGINT", "DOUBLE"}:
        return "DOUBLE"
    return kinds.pop() if len(kinds) == 1 else "VARCHAR"


def _pandas_type(dtype):
    kind = getattr(dtype, "kind", "O")
    if kind == "i":
        return "BIGINT"
    if kind == "u":
        return "UBIGINT"
    if kind == "f":
        return "DOUBLE"
    if kind == "b":
        return "BOOLEAN"
    if kind == "M":
        return "TIMESTAMPTZ" if getattr(dtype, "tz", None) is not None else "TIMESTAMP"
    return "VARCHAR"


def _tabular(value):
    """O valor é uma tabela? (DataFrame/Series do pandas, Table, lista de dicts). Devolve a tabela ou None."""
    pd = sys.modules.get("pandas")
    if pd is not None:
        if isinstance(value, pd.DataFrame):
            return value
        if isinstance(value, pd.Series):
            return value.to_frame()
    if isinstance(value, Table):
        return value
    if isinstance(value, list) and value and all(isinstance(x, dict) for x in value):
        return Table.from_dicts(value)
    return None


def _flat(df):
    """O DataFrame como o pipeline o vê: o índice com significado (groupby, set_index) vira coluna, e os nomes não se repetem."""
    if not isinstance(df.index, sys.modules["pandas"].RangeIndex) or df.index.name is not None:
        df = df.reset_index()
    df = df.copy(deep=False)
    df.columns = _unique([str(c) for c in df.columns])
    return df


_SIZED = {"i1": "TINYINT", "i2": "SMALLINT", "i4": "INTEGER", "u1": "UTINYINT", "u2": "USMALLINT", "u4": "UINTEGER", "f4": "FLOAT"}


def _column_type(col):
    """O tipo que uma coluna do pandas terá no DuckDB: em JSON, o de `_pandas_type`; em Parquet, o tamanho e os objetos contam."""
    dtype = col.dtype
    if not _CAPS["pyarrow"]:
        return _pandas_type(dtype)
    kind = getattr(dtype, "kind", "O")
    if kind == "O":
        return _plain_type(col.dropna().tolist()).split("(")[0]
    if kind == "M" and getattr(dtype, "tz", None) is None and "[ns]" in str(dtype):
        return "TIMESTAMP_NS"
    return _SIZED.get("%s%s" % (kind, getattr(dtype, "itemsize", "")), _pandas_type(dtype))


def _schema(value):
    """As colunas (nome e tipo) que a tabela terá quando uma célula SQL a usar, para o autocomplete. Só olha as primeiras linhas."""
    try:
        tab = _tabular(value[:200] if isinstance(value, list) else value)
        if isinstance(tab, Table):
            cols = [(n, _plain_type([r[i] for r in tab.rows[:200]])) for i, n in enumerate(_unique(tab.columns))]
        else:
            df = _flat(tab.head(200))
            cols = [(n, _column_type(df[n])) for n in df.columns]
        return [{"name": n, "type": t} for n, t in cols[:1000]]
    except Exception:
        return None  # não vale derrubar a célula: ficam os nomes das colunas, sem o tipo


def _to_payload(tab):
    pd = sys.modules.get("pandas")
    if pd is not None and isinstance(tab, pd.DataFrame):
        df = _flat(tab)
        if _CAPS["pyarrow"]:
            path = os.path.join(_TMP, uuid.uuid4().hex + ".parquet")
            try:
                df.to_parquet(path, index=False)
                return {"format": "parquet", "path": path}
            except Exception:
                try:
                    os.remove(path)
                except OSError:
                    pass  # tipos que o Arrow não converte (objetos misturados): vai em JSON
        cols = [{"name": n, "type": _pandas_type(df[n].dtype)} for n in df.columns]
        rows = [[_json_value(v) for v in r] for r in df.itertuples(index=False, name=None)]
        return {"format": "json", "columns": cols, "rows": rows}
    names = _unique(tab.columns)
    rows = [[_json_value(v) for v in r] for r in tab.rows]
    cols = [{"name": n, "type": _plain_type([r[i] for r in tab.rows])} for i, n in enumerate(names)]
    return {"format": "json", "columns": cols, "rows": rows}


# --- Exibição ---------------------------------------------------------------------------------------------------------------
_REPRS = [
    ("_repr_html_", "text/html"),
    ("_repr_markdown_", "text/markdown"),
    ("_repr_svg_", "image/svg+xml"),
    ("_repr_png_", "image/png"),
    ("_repr_jpeg_", "image/jpeg"),
]


def _mime_bundle(value):
    data = {}
    if not isinstance(value, type):
        for attr, mime in _REPRS:
            fn = getattr(value, attr, None)
            if not callable(fn):
                continue
            try:
                out = fn()
            except Exception:
                continue
            if isinstance(out, tuple):
                out = out[0]
            if out is None:
                continue
            if isinstance(out, (bytes, bytearray)):
                out = base64.b64encode(bytes(out)).decode("ascii")
            data[mime] = str(out)
    data["text/plain"] = repr(value)
    return data


def display(*objs):
    """Mostra cada objeto como saída da célula (como no Jupyter)."""
    for obj in objs:
        _flush_streams()
        _send({"type": "display", "id": _current, "data": _mime_bundle(obj)})


# --- O módulo `dbaser` que as células enxergam ------------------------------------------------------------------------------
def _variable(name, reply):
    """A extensão respondeu que o nome é de uma variável daqui (com a célula rodando, só este processo consegue lê-la): a tabela dela."""
    tab = _tabular(_ns[name]) if name in _ns else None
    if tab is None:
        raise DbaserError(reply["missing"])
    return _to_payload(tab)


def _table(name):
    """O resultado de um nó (ou de `dbaser.save`) como DataFrame/Table."""
    reply = _rpc("table", name=name)
    return _from_payload(_variable(name, reply) if reply.get("format") == "variable" else reply)


def _sql(query, connection=None):
    """Executa SQL: sem `connection`, no DuckDB do notebook (onde os nós são tabelas); com ela (nome ou id), numa conexão do DBaser.

    No DuckDB do notebook, as tabelas do Python que a consulta cita pelo nome (`SELECT * FROM clientes`) vão junto.
    """
    tables = {}
    if connection is None:
        for word in set(re.findall(r"[A-Za-z_][A-Za-z0-9_]*", query)):
            if word.startswith("_") or word not in _ns:
                continue
            tab = _tabular(_ns[word])
            if tab is not None:
                tables[word] = _to_payload(tab)
    return _from_payload(_rpc("sql", query=query, connection=connection, tables=tables))


def _save(name, data):
    """Guarda uma tabela no pipeline com este nome (as células SQL `local` passam a enxergá-la)."""
    tab = _tabular(data)
    if tab is None:
        raise TypeError("dbaser.save() expects a table (pandas DataFrame, dbaser.Table or a list of dicts)")
    _rpc("save", name=name, table=_to_payload(tab))


def _connections():
    """As conexões do DBaser (nome e tipo)."""
    return _rpc("connections")


def _write(data, table=None, connection=None, mode=None, file=None):
    """Grava uma tabela (DataFrame, Table, lista de dicts) ou um nó (pelo nome) numa tabela de uma conexão do DBaser, ou num arquivo.

    Tabela: `table` e `connection`; mode "append" (padrão; cria se não existe), "overwrite" ou "create"; numa transação.
    Arquivo: `file` (.csv, .tsv, .parquet, .xlsx, .json, .jsonl; relativo à pasta do notebook, ou
    "${workspaceFolder}/..." a partir da pasta do projeto); mode "overwrite" (padrão), "append", "create".
    """
    if (file is None) == (table is None):
        raise TypeError("dbaser.write() needs either table= (with connection=) or file=")
    params = {"mode": mode or ("overwrite" if file is not None else "append")}
    if file is not None:
        params["file"] = file
    else:
        params.update(target=table, connection=connection)
    if isinstance(data, str):
        reply = _rpc("write", node=data, **params)
        return _rpc("write", node=data, table=_variable(data, reply), **params) if reply.get("format") == "variable" else reply
    tab = _tabular(data)
    if tab is None:
        raise TypeError("dbaser.write() expects a table (pandas DataFrame, dbaser.Table, a list of dicts) or a node name")
    return _rpc("write", table=_to_payload(tab), **params)


dbaser = types.ModuleType("dbaser")
dbaser.__doc__ = "DBaser notebook helpers: table(), sql(), save(), write(), connections(), display(), Table."
dbaser.table = _table
dbaser.sql = _sql
dbaser.save = _save
dbaser.connections = _connections
dbaser.write = _write
dbaser.display = display
dbaser.Table = Table
dbaser.DbaserError = DbaserError
sys.modules["dbaser"] = dbaser

_ns = {"__name__": "__main__", "__builtins__": builtins, "dbaser": dbaser, "display": display}
_injected = {}  # nó -> versão já posta como variável


# --- Execução ---------------------------------------------------------------------------------------------------------------
def _inject(nodes, tree, fresh):
    """Os nós citados pelo código viram variáveis: de novo só quando o nó foi executado outra vez desde a última vez.

    `fresh`: os que esta célula muda ou refaz com o mesmo nome (`vendas = vendas.dropna()`). Esses vêm sempre, senão repetir a célula
    partiria do que ela mesma deixou. Os que vieram agora ficam em `_last_injected`: a variável que havia com esse nome foi trocada.
    """
    used = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name)}
    for name, version in nodes.items():
        if name in used and (name in fresh or _injected.get(name) != version):
            _ns[name] = _table(name)
            _injected[name] = version
            _last_injected.append(name)


# --- Objetos de uma célula: as tabelas que ela criou ou alterou (o nó é um deles) -----------------------------------------------
_HIDDEN = {"dbaser", "display"}


def _identities():
    return {k: id(v) for k, v in _ns.items() if not k.startswith("_") and k not in _HIDDEN}


def _base_name(node):
    while isinstance(node, (ast.Subscript, ast.Attribute)):
        node = node.value
    return node.id if isinstance(node, ast.Name) else None


def _mutated(tree):
    """Nomes alterados no lugar: `df["x"] = ...`, `df.loc[...] = ...`, `del df["x"]`, `df.drop(..., inplace=True)`."""
    names = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Subscript, ast.Attribute)) and isinstance(node.ctx, (ast.Store, ast.Del)):
            name = _base_name(node.value)
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and any(k.arg == "inplace" for k in node.keywords):
            name = _base_name(node.func.value)
        else:
            continue
        if name:
            names.add(name)
    return names


def _table_info(name, value):
    """Nome, tipo, linhas e colunas de um valor tabular (sem converter nada), ou None."""
    pd = sys.modules.get("pandas")
    try:
        if pd is not None and isinstance(value, pd.DataFrame):
            return {"name": name, "kind": "DataFrame", "rows": int(len(value)), "columns": [str(c) for c in list(value.columns)[:200]]}
        if pd is not None and isinstance(value, pd.Series):
            return {"name": name, "kind": "Series", "rows": int(len(value)), "columns": [str(value.name if value.name is not None else name)]}
        if isinstance(value, Table):
            return {"name": name, "kind": "Table", "rows": len(value.rows), "columns": list(value.columns)[:200]}
        if isinstance(value, list) and value and isinstance(value[0], dict):
            return {"name": name, "kind": "list", "rows": len(value), "columns": [str(k) for k in list(value[0].keys())[:200]]}
    except Exception:
        return None
    return None


def _head(tab, n):
    pd = sys.modules.get("pandas")
    if pd is not None and isinstance(tab, pd.DataFrame):
        return tab.head(n)
    return Table(tab.columns, tab.rows[:n], tab.types)


def _run_cell(code, name, nodes, fresh=()):
    filename = "<%s>" % name
    linecache.cache[filename] = (len(code), None, code.splitlines(True), filename)
    tree = ast.parse(code, filename, "exec")
    _inject(nodes, tree, fresh)
    _last_tree[0] = tree
    _last_before[0] = _identities()  # depois de injetar os nós vindos do SQL: eles não são objetos desta célula
    # exec/eval de propósito: este processo É o kernel que roda o código que a pessoa escreveu na célula (como o ipykernel).
    # A última expressão é avaliada à parte para mostrar o valor (como no Jupyter); `;` no fim esconde.
    last = None
    if tree.body and isinstance(tree.body[-1], ast.Expr) and not code.rstrip().endswith(";"):
        last = ast.Expression(tree.body.pop().value)
    exec(compile(tree, filename, "exec"), _ns)
    if last is None:
        return None
    value = eval(compile(last, filename, "eval"), _ns)
    if value is not None:
        _ns["_"] = value
    return value


def _error(e):
    te = traceback.TracebackException.from_exception(e)
    te.stack = traceback.StackSummary.from_list([f for f in te.stack if f.filename != __file__])
    message = "Execution interrupted." if isinstance(e, KeyboardInterrupt) else str(e)
    return {"name": type(e).__name__, "message": message, "traceback": "".join(te.format())}


_last_tree = [None]
_last_before = [{}]
_last_injected = []


def _execute(req):
    """Roda a célula e diz o que ela produziu.

    `objects`: as tabelas (DataFrame, Series, Table, lista de dicts) que a célula criou, reatribuiu ou alterou. `node`: a que entra no
    pipeline — a variável com o nome do nó; se o nome é automático (`auto`) e a célula criou uma tabela só, ela (o nó adota o nome);
    senão a última expressão, se for tabela (fica numa variável com o nome do nó). `taken`: nomes que já são nós de outras células (não são
    adotados: a célula que só altera um nó alheio não vira dona dele). `preview`: as primeiras linhas do que a célula mostra.
    `injected` (também quando a célula falha): os nós que viraram variáveis agora, por cima do que havia com esses nomes.
    """
    global _current
    _current = req["id"]
    reply = {"type": "done", "id": req["id"], "ok": True}
    name = req.get("name") or "cell"
    _last_tree[0] = None
    _last_before[0] = _identities()
    _last_injected.clear()
    try:
        _executing.set()
        try:
            value = _run_cell(req.get("code", ""), name, req.get("nodes") or {}, req.get("fresh") or ())
        finally:
            _executing.clear()
        mutated = _mutated(_last_tree[0]) if _last_tree[0] is not None else set()
        objects = []
        for k, v in list(_ns.items()):
            if k.startswith("_") or k in _HIDDEN or (_last_before[0].get(k) == id(v) and k not in mutated):
                continue
            info = _table_info(k, v)
            if info:
                objects.append(info)
        tab = _tabular(value)
        node = None
        if any(o["name"] == name for o in objects):
            node = {"name": name, "adopted": False}
        elif req.get("auto") and len(objects) == 1 and objects[0]["name"].lower() not in {n.lower() for n in req.get("taken") or []}:
            node = {"name": objects[0]["name"], "adopted": True}
        elif tab is not None:
            _ns[name] = value  # a última expressão vira a variável do nó: as outras células a usam pelo nome
            info = _table_info(name, value)
            if info and not any(o["name"] == name for o in objects):
                objects.append(info)
            node = {"name": name, "adopted": False}
        if node:
            info = next((o for o in objects if o["name"] == node["name"]), None) or _table_info(node["name"], _ns.get(node["name"]))
            node.update({"rows": info["rows"] if info else 0, "columns": info["columns"] if info else []})
        for o in objects:
            o["schema"] = _schema(_ns.get(o["name"]))
        reply["objects"] = objects
        reply["node"] = node
        if tab is not None:
            reply["preview"] = _to_payload(_head(tab, max(1, int(req.get("preview") or 200))))
            reply["previewTotal"] = len(tab.rows) if isinstance(tab, Table) else int(len(tab))
        elif value is not None:
            display(value)
    except BaseException as e:  # noqa: B902 — SystemExit e KeyboardInterrupt também viram erro da célula
        _executing.clear()
        reply = {"type": "done", "id": req["id"], "ok": False, "error": _error(e)}
    reply["injected"] = list(_last_injected)
    while True:  # um "interromper" atrasado não pode impedir a resposta
        try:
            _flush_streams()
            _send(reply)
            break
        except KeyboardInterrupt:
            continue
    _current = None


_requests = queue.Queue()


def _reader():
    try:
        for line in _proto_in:
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            kind = msg.get("type")
            if kind == "reply":
                box = _pending.get(msg.get("id"))
                if box is not None:
                    box.put(msg)
            elif kind == "interrupt":
                if _executing.is_set():
                    _thread.interrupt_main()
            elif kind in ("execute", "op"):
                _requests.put(msg)
            elif kind == "shutdown":
                break
    finally:
        _requests.put(None)


def main():
    # a pasta do notebook no lugar da pasta deste arquivo: `import modulo_local` funciona como no Jupyter
    sys.path[0] = os.getcwd()
    _send({"type": "hello", "python": sys.version.split()[0], "executable": sys.executable, **_CAPS})
    threading.Thread(target=_reader, daemon=True).start()
    threading.Thread(target=_flusher, daemon=True).start()
    while True:
        try:
            req = _requests.get()
        except KeyboardInterrupt:
            continue
        if req is None:
            break
        try:
            if req.get("type") == "op":
                _op(req)
            else:
                _execute(req)
        except KeyboardInterrupt:
            continue


# --- Autocomplete: os nomes que existem agora ---------------------------------------------------------------------------------
_MISSING = object()


def _peek(value, name):
    """O atributo `name`, sem executar código de ninguém: uma propriedade (que poderia calcular ou consultar algo) não é lida."""
    if isinstance(value, types.ModuleType):
        return vars(value).get(name, _MISSING)
    raw = inspect.getattr_static(value, name, _MISSING)
    if isinstance(raw, (staticmethod, classmethod)):
        return raw.__func__
    return raw if inspect.isroutine(raw) or isinstance(raw, type) or not hasattr(type(raw), "__get__") else _MISSING


def _describe(name, value):
    if value is _MISSING:
        return {"name": name, "kind": "property"}
    kind = "module" if isinstance(value, types.ModuleType) else "class" if isinstance(value, type) else "function" if callable(value) else "variable"
    return {"name": name, "kind": kind, **({} if kind != "variable" else {"type": type(value).__name__})}


def _complete(path):
    """O que pode vir depois de `path.` (vazio: as variáveis que as células deixaram)."""
    if not path:
        return [_describe(k, v) for k, v in list(_ns.items()) if not k.startswith("_")]
    first, *rest = path.split(".")
    value = _ns.get(first, _MISSING)
    for name in rest:
        value = _MISSING if value is _MISSING else _peek(value, name)
    if value is _MISSING:
        return []
    return [_describe(n, _peek(value, n)) for n in dir(value) if isinstance(n, str) and n.isidentifier()][:5000]


def _op(req):
    """Pedidos da extensão entre execuções: `export` (uma tabela do Python), `del` (apaga a variável), `rename` (renomeia), `complete`."""
    reply = {"type": "opdone", "id": req.get("id")}
    try:
        kind, name = req.get("op"), req.get("name")
        if kind == "export":
            tab = _tabular(_ns.get(name)) if name in _ns else None
            if tab is None:
                raise KeyError("%s is not a table in the Python process" % name)
            reply["result"] = _to_payload(tab)
        elif kind == "del":
            _ns.pop(name, None)
            reply["result"] = None
        elif kind == "rename":
            if name not in _ns:
                raise KeyError("%s does not exist in the Python process" % name)
            _ns[req.get("to")] = _ns.pop(name)
            reply["result"] = None
        elif kind == "complete":
            reply["result"] = _complete(name)
        else:
            raise ValueError("unknown request %s" % kind)
    except Exception as e:
        reply["error"] = str(e)
    _send(reply)


if __name__ == "__main__":
    main()
