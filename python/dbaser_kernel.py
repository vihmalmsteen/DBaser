"""DBaser: o processo Python das células de notebook (.dbnb).

Conversa com a extensão por JSON, uma mensagem por linha: os pedidos chegam pela entrada padrão e as respostas saem pela saída
padrão ORIGINAL, guardada antes de qualquer coisa. Depois disso, o que o código da célula (ou uma biblioteca em C) escrever no
stdout/stderr vira saída da célula, sem nunca misturar com o protocolo.

Só usa a biblioteca padrão. Com pandas instalado, as tabelas viram DataFrame; com pyarrow também, trafegam em Parquet (rápido,
com os tipos certos). Sem pandas, viram `dbaser.Table` (colunas + linhas).

Mensagens da extensão:  execute {id, code, name, nodes: {nó: versão}} · reply {id, result | error} · interrupt · shutdown
Mensagens para ela:     hello · stream {id, name, text} · display {id, data: {mime: texto}} · rpc {id, method, params}
                        done {id, ok, table?, error?: {name, message, traceback}}
"""

import ast
import base64
import builtins
import datetime
import decimal
import importlib.util
import io
import itertools
import json
import linecache
import math
import os
import queue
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


def _to_payload(tab):
    pd = sys.modules.get("pandas")
    if pd is not None and isinstance(tab, pd.DataFrame):
        df = tab
        if not isinstance(df.index, pd.RangeIndex) or df.index.name is not None:
            df = df.reset_index()  # o índice com significado (groupby, set_index) vira coluna
        df = df.copy(deep=False)
        df.columns = _unique([str(c) for c in df.columns])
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
def _table(name):
    """O resultado de um nó (ou de `dbaser.save`) como DataFrame/Table."""
    return _from_payload(_rpc("table", name=name))


def _sql(query, connection=None):
    """Executa SQL: sem `connection`, no DuckDB do notebook (onde os nós são tabelas); com ela (nome ou id), numa conexão do DBaser."""
    return _from_payload(_rpc("sql", query=query, connection=connection))


def _save(name, data):
    """Guarda uma tabela no pipeline com este nome (as células SQL `local` passam a enxergá-la)."""
    tab = _tabular(data)
    if tab is None:
        raise TypeError("dbaser.save() expects a table (pandas DataFrame, dbaser.Table or a list of dicts)")
    _rpc("save", name=name, table=_to_payload(tab))


def _connections():
    """As conexões do DBaser (nome e tipo)."""
    return _rpc("connections")


def _write(data, table, connection, mode="append"):
    """Grava uma tabela (DataFrame, Table, lista de dicts) ou um nó (pelo nome) numa tabela de uma conexão do DBaser.

    mode: "append" (cria se não existe), "overwrite" (apaga o que havia) ou "create" (a tabela não pode existir). Numa transação.
    """
    if isinstance(data, str):
        return _rpc("write", node=data, target=table, connection=connection, mode=mode)
    tab = _tabular(data)
    if tab is None:
        raise TypeError("dbaser.write() expects a table (pandas DataFrame, dbaser.Table, a list of dicts) or a node name")
    return _rpc("write", table=_to_payload(tab), target=table, connection=connection, mode=mode)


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
def _inject(nodes, tree):
    """Os nós citados pelo código viram variáveis (de novo só quando o nó foi executado outra vez desde a última vez)."""
    used = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name)}
    for name, version in nodes.items():
        if name in used and _injected.get(name) != version:
            _ns[name] = _table(name)
            _injected[name] = version


def _run_cell(code, name, nodes):
    filename = "<%s>" % name
    linecache.cache[filename] = (len(code), None, code.splitlines(True), filename)
    tree = ast.parse(code, filename, "exec")
    _inject(nodes, tree)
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


def _execute(req):
    global _current
    _current = req["id"]
    reply = {"type": "done", "id": req["id"], "ok": True}
    try:
        _executing.set()
        try:
            value = _run_cell(req.get("code", ""), req.get("name") or "cell", req.get("nodes") or {})
        finally:
            _executing.clear()
        tab = _tabular(value)
        if tab is not None:
            reply["table"] = _to_payload(tab)
        elif value is not None:
            display(value)
    except BaseException as e:  # noqa: B902 — SystemExit e KeyboardInterrupt também viram erro da célula
        _executing.clear()
        reply = {"type": "done", "id": req["id"], "ok": False, "error": _error(e)}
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
            elif kind == "execute":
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
            _execute(req)
        except KeyboardInterrupt:
            continue


if __name__ == "__main__":
    main()
