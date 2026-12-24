import type { Atom } from './atoms';
import { isComma, wordAt } from './clauses';
import { isComment, Layout, type CaseOptions } from './layout';
import { firstAtom, isAtom, isParen, lastAtom, type Node } from './nodes';
import { blank, group, hard, indent, line, suffix, type Doc } from './printer';
import { markWords, startsQuery } from './words';

// ---------------------------------------------------------------------------------------------------------------------
// O script: separa os comandos e dispõe os que têm outros dentro (BEGIN ... END, IF, laços, rotinas). Não precisa entender tudo:
// o que não reconhece sai em uma linha, com as mesmas peças. No SQL Server o `;` é opcional, então o começo de cada comando é
// deduzido pela palavra que o abre.
// ---------------------------------------------------------------------------------------------------------------------

export interface ScriptOptions extends CaseOptions {
  /** SQL Server: comandos sem `;`, IF e WHILE sem THEN nem DO. */
  tsql: boolean;
  /** Corpo de uma função do PostgreSQL: blocos em qualquer lugar e a seção DECLARE. */
  plpgsql: boolean;
}

/** Um comando (ou um comentário, ou uma linha do programa cliente) do script. */
export interface Entry {
  doc: Doc;
  first: Atom;
  last: Atom;
  /** O que vem depois é a continuação dele: não entra linha em branco. */
  open?: boolean;
  /** Vem colado no anterior: `END$$`. */
  joined?: boolean;
}

const words = (list: string): Set<string> => new Set(list.split(/\s+/).filter(Boolean));

/** Palavras que abrem um comando. */
const COMMANDS = words(`
  SELECT WITH INSERT UPDATE DELETE MERGE REPLACE VALUES FROM TABLE CREATE ALTER DROP TRUNCATE RENAME COMMENT GRANT REVOKE DENY SHOW DESCRIBE DESC EXPLAIN USE SET RESET PRAGMA
  CALL EXEC EXECUTE PRINT RAISERROR THROW RETURN LEAVE ITERATE EXIT CONTINUE BREAK GOTO RAISE PERFORM SIGNAL RESIGNAL OPEN CLOSE FETCH MOVE DEALLOCATE COMMIT ROLLBACK SAVEPOINT
  SAVE RELEASE START BEGIN END ABORT LOCK UNLOCK ANALYZE VACUUM OPTIMIZE REFRESH COPY EXPORT IMPORT ATTACH DETACH INSTALL LOAD FORCE CHECKPOINT SUMMARIZE PIVOT UNPIVOT REINDEX
  CLUSTER KILL FLUSH LISTEN NOTIFY UNLISTEN PREPARE DEALLOCATE DO WAITFOR BACKUP RESTORE DBCC CACHE UNCACHE MSCK DECLARE GET NULL IF WHILE LOOP REPEAT FOR FOREACH CASE ASSERT DISCARD
  RECONFIGURE BULK HANDLER CHECKSUM REPAIR DISCONNECT`);
const QUERIES = words('SELECT WITH INSERT UPDATE DELETE MERGE REPLACE VALUES FROM EXPLAIN DESCRIBE DESC SUMMARIZE PIVOT UNPIVOT');
const DEFINITIONS = words('CREATE ALTER DROP TRUNCATE GRANT REVOKE DENY COMMENT DECLARE RENAME');
/** Os que podem ser o corpo (de um comando só) de uma rotina, de um IF ou de um HANDLER. */
const BODY = words('SELECT INSERT UPDATE DELETE REPLACE SET CALL IF CASE WHILE LOOP REPEAT RETURN SIGNAL RESIGNAL LEAVE ITERATE ROLLBACK COMMIT GET CLOSE BEGIN WITH TRUNCATE');
/** No SQL Server, abrem um comando em qualquer lugar em que não sejam um nome. */
const TSQL_ALWAYS = words('BEGIN DECLARE WHILE PRINT RAISERROR THROW COMMIT ROLLBACK RETURN TRUNCATE WAITFOR DEALLOCATE GOTO BREAK CONTINUE');
/** E estes, só no começo de uma linha: também servem de nome ou de parte de outro comando. */
const TSQL_ON_NEW_LINE = words('OPEN CLOSE USE FETCH SAVE GRANT REVOKE DENY KILL DBCC BULK BACKUP RESTORE RECONFIGURE WITH');
const SEPARABLE = words('SELECT INSERT UPDATE DELETE MERGE WITH CREATE ALTER DROP TRUNCATE');
const ROUTINES = words('FUNCTION PROCEDURE PROC TRIGGER EVENT');
const TRANSACTION = words('TRANSACTION TRAN WORK DEFERRED IMMEDIATE EXCLUSIVE CONCURRENT ISOLATION READ DISTRIBUTED DIALOG CONVERSATION');
const NONE = new Set<string>();

export class Script extends Layout {
  private i = 0;
  /** Quantos blocos estão abertos: fora deles, END não fecha nada. */
  private depth = 0;
  /** Na seção DECLARE do PL/pgSQL, em que cada item é `nome tipo`. */
  private declaring = false;

  constructor(private readonly nodes: Node[], protected override readonly options: ScriptOptions) {
    super(options);
  }

  private word(k = 0): string {
    return wordAt(this.nodes, this.i + k);
  }

  /** A palavra depois dos comentários, e a posição dela. */
  private wordPast(from: number): { word: string; at: number } {
    let at = from;
    while (isComment(this.nodes[at])) at++;
    return { word: wordAt(this.nodes, at), at };
  }

  /** Escreve a palavra-chave em `i` e anda. */
  private keyword(): string {
    const a = this.nodes[this.i++] as Atom;
    a.role = 'keyword';
    return this.text(a);
  }

  private get blocks(): boolean {
    return this.options.tsql || this.options.plpgsql || this.depth > 0;
  }

  // --- a lista de comandos ---------------------------------------------------------------------------------------------

  /** Os comandos a partir daqui, até uma das palavras de `stops` no lugar em que começaria um comando. */
  entries(stops: Set<string> = NONE): Entry[] {
    const out: Entry[] = [];
    while (this.i < this.nodes.length) {
      const n = this.nodes[this.i]!;
      if (isAtom(n) && (n.kind === 'comment' || n.kind === 'raw' || n.kind === 'delimiter' || n.up === ';')) {
        this.i++;
        const before = out[out.length - 1];
        const text = n.text;
        if (before && n.kind === 'comment' && n.lines === 0) {
          before.doc = [before.doc, suffix(text)];
          before.last = n;
        } else if (before && n.up === ';' && lastAtom(before.last).up !== ';' && before.last.kind !== 'raw') {
          before.doc = [before.doc, ';'];
          before.last = n;
        } else out.push({ doc: text, first: n, last: n, ...(n.kind === 'delimiter' && n.lines === 0 ? { joined: true } : {}) });
        continue;
      }
      if (stops.has(this.word())) break;
      out.push(this.entry());
    }
    return out;
  }

  private entry(): Entry {
    const from = this.i;
    const first = firstAtom(this.nodes[from]!);
    const { doc, open } = this.command();
    if (this.i === from) this.i++; // nunca fica parado
    let last = lastAtom(this.nodes[this.i - 1]!);
    const parts: Doc[] = [doc];
    const end = this.nodes[this.i];
    if (!open && isAtom(end) && end.up === ';') {
      parts.push(';');
      last = end;
      this.i++;
    }
    return { doc: parts, first, last, ...(open ? { open } : {}) };
  }

  /** Os comandos de um bloco, com as linhas em branco (até uma) que a pessoa deixou entre eles. */
  private body(entries: Entry[]): Doc[] {
    return entries.flatMap((e, i) => (i === 0 ? [e.doc] : [e.joined ? '' : e.first.lines > 1 ? blank : hard, e.doc]));
  }

  private block(stops: Set<string>): Doc {
    this.depth++;
    const entries = this.entries(stops);
    this.depth--;
    return entries.length ? indent([hard, ...this.body(entries)]) : '';
  }

  // --- um comando ------------------------------------------------------------------------------------------------------

  private command(): { doc: Doc; open?: boolean } {
    const label = this.label();
    if (label) return { doc: [label.doc, label.sameLine ? ' ' : hard, this.command().doc] };
    const w = this.word();
    const next = this.word(1);
    switch (w) {
      case 'BEGIN': {
        const after = this.nodes[this.i + 1];
        if (!TRANSACTION.has(next) && after && !(isAtom(after) && (after.up === ';' || after.kind === 'delimiter' || after.kind === 'raw'))) return { doc: this.begin() };
        break;
      }
      case 'IF':
        if (this.blocks || this.ahead('THEN') || this.ahead('BEGIN')) return { doc: this.if() };
        break;
      case 'WHILE':
        return { doc: this.while() };
      case 'LOOP':
        if (this.blocks) return { doc: [this.keyword(), this.block(words('END')), this.end('LOOP')] };
        break;
      case 'REPEAT':
        if (this.blocks) return { doc: this.repeat() };
        break;
      case 'FOR':
      case 'FOREACH':
        if (this.blocks && this.ahead('LOOP')) return { doc: this.loopWith('LOOP') };
        if (this.blocks && this.ahead('DO')) return { doc: this.loopWith('DO') };
        break;
      case 'CASE':
        if (this.blocks && this.ahead('THEN')) return { doc: this.case() };
        break;
      case 'DECLARE':
        if (this.options.plpgsql && !(this.nodes[this.i + 1] && ['CURSOR'].includes(this.word(2)) && this.depth > 0)) return { doc: this.declarations(), open: true };
        if (this.word(1) !== '' && this.word(2) === 'HANDLER') return { doc: this.handler() };
        break;
      case 'CREATE':
      case 'ALTER': {
        const routine = this.routine();
        if (routine) return routine;
      }
    }
    return { doc: this.simple(this.collect()) };
  }

  /** `<<nome>>` (PL/pgSQL) ou `nome:` (MySQL) antes de um laço ou bloco. */
  private label(): { doc: Doc; sameLine: boolean } | undefined {
    const [a, b, c] = this.nodes.slice(this.i, this.i + 3);
    if (isAtom(a) && a.up === '<<' && isAtom(b) && isAtom(c) && c.up === '>>' && this.i + 3 < this.nodes.length) {
      this.i += 3;
      return { doc: `<<${b.text}>>`, sameLine: false };
    }
    if (isAtom(a) && (a.kind === 'word' || a.kind === 'quoted') && isAtom(b) && b.up === ':' && ['LOOP', 'WHILE', 'REPEAT', 'BEGIN', 'FOR'].includes(this.word(2))) {
      this.i += 2;
      return { doc: `${a.text}:`, sameLine: true };
    }
    return undefined;
  }

  /** A palavra aparece antes do fim do comando? */
  private ahead(word: string): boolean {
    for (let k = this.i + 1; k < this.nodes.length; k++) {
      const n = this.nodes[k]!;
      if (isAtom(n) && (n.up === ';' || n.kind === 'raw' || n.kind === 'delimiter')) return false;
      if (wordAt(this.nodes, k) === word) return true;
    }
    return false;
  }

  /** `END`, o que o completa (`IF`, `LOOP`, `TRY`) e o nome do bloco. */
  private end(suffixWord?: string): Doc {
    const { word, at } = this.wordPast(this.i);
    if (word !== 'END') return '';
    const comments = this.nodes.slice(this.i, at) as Atom[];
    this.i = at;
    const out: Doc[] = [hard, this.keyword()];
    if (suffixWord && this.word() === suffixWord) out.push(' ', this.keyword());
    const n = this.nodes[this.i];
    const after = this.nodes[this.i + 1];
    if (isAtom(n) && (n.kind === 'word' || n.kind === 'quoted') && n.lines === 0 && !COMMANDS.has(n.up) && n.up !== 'ELSE' && (!after || (isAtom(after) && (after.up === ';' || after.kind === 'delimiter')))) {
      out.push(' ', n.text);
      this.i++;
    }
    return [comments.map((c) => (c.lines === 0 ? suffix(c.text) : [hard, c.text])), out];
  }

  private begin(): Doc {
    const out: Doc[] = [this.keyword()];
    const kind = this.word();
    if (kind === 'TRY' || kind === 'CATCH' || kind === 'ATOMIC') out.push(' ', this.keyword());
    if (kind === 'NOT' && this.word(1) === 'ATOMIC') out.push(' ', this.keyword(), ' ', this.keyword());
    out.push(this.block(words('END EXCEPTION')));
    if (this.word() === 'EXCEPTION') out.push(hard, this.keyword(), indent(this.whens()));
    out.push(this.end(kind));
    // o CATCH é a outra metade do TRY
    if (kind === 'TRY' && this.word() === 'BEGIN' && this.word(1) === 'CATCH') out.push(hard, this.begin());
    return out;
  }

  /** WHEN condição THEN comandos, no EXCEPTION e no CASE de uma rotina. */
  private whens(): Doc[] {
    const out: Doc[] = [];
    for (;;) {
      const { word, at } = this.wordPast(this.i);
      if (word !== 'WHEN') return out;
      for (; this.i < at; this.i++) out.push(hard, (this.nodes[this.i] as Atom).text);
      out.push(hard, this.condition('THEN'), this.block(words('WHEN ELSE END')));
    }
  }

  /** De uma palavra até outra (`IF ... THEN`), com uma condição por linha se não couber. */
  private condition(until: string): Doc {
    const head = this.keyword();
    const from = this.i;
    while (this.i < this.nodes.length && this.word() !== until && !this.stopped()) this.i++;
    const nodes = this.nodes.slice(from, this.i);
    markWords(nodes, 'query');
    const [first, ...rest] = this.conditions(nodes);
    const close = this.word() === until ? this.keyword() : '';
    return group([head, ' ', first!, indent(rest.map((p) => [line, p])), close ? [rest.length ? line : ' ', close] : '']);
  }

  private stopped(): boolean {
    const n = this.nodes[this.i];
    return isAtom(n) && (n.up === ';' || n.kind === 'raw' || n.kind === 'delimiter');
  }

  private if(): Doc {
    const then = this.ahead('THEN') && !this.options.tsql;
    if (!then) return this.tsqlControl(true);
    const out: Doc[] = [this.condition('THEN'), this.block(words('ELSEIF ELSIF ELSE END'))];
    for (;;) {
      const w = this.word();
      if (w === 'ELSEIF' || w === 'ELSIF') out.push(hard, this.condition('THEN'), this.block(words('ELSEIF ELSIF ELSE END')));
      else if (w === 'ELSE') out.push(hard, this.keyword(), this.block(words('END')));
      else break;
    }
    return [out, this.end('IF')];
  }

  /** IF e WHILE do SQL Server: a condição vai até onde começa o comando (ou o bloco) que eles controlam. */
  private tsqlControl(orElse: boolean): Doc {
    const from = this.i;
    const head = this.keyword();
    while (this.i < this.nodes.length && !this.stopped() && !this.startsCommand(from, this.i)) this.i++;
    const nodes = this.nodes.slice(from + 1, this.i);
    markWords(nodes, 'query');
    const [first, ...rest] = this.conditions(nodes);
    const out: Doc[] = [group([head, ' ', first!, indent(rest.map((p) => [line, p]))]), this.controlled()];
    if (!orElse) return out;
    const { word, at } = this.wordPast(this.i);
    if (word !== 'ELSE') return out;
    for (; this.i < at; this.i++) {
      const c = this.nodes[this.i] as Atom;
      out.push(c.lines === 0 ? suffix(c.text) : [hard, c.text]);
    }
    out.push(hard, this.keyword());
    if (this.word() === 'IF') out.push(' ', this.if());
    else out.push(this.controlled());
    return out;
  }

  /** O comando de um IF: um bloco fica na mesma coluna; um comando só, recuado. */
  private controlled(): Doc {
    const comments: Doc[] = [];
    while (isComment(this.nodes[this.i])) comments.push(hard, (this.nodes[this.i++] as Atom).text);
    if (this.i >= this.nodes.length || this.stopped()) return comments;
    const isBlock = this.word() === 'BEGIN' && !TRANSACTION.has(this.word(1));
    this.depth++;
    const entry = this.entry();
    this.depth--;
    return isBlock ? [comments, hard, entry.doc] : indent([comments, hard, entry.doc]);
  }

  private while(): Doc {
    if (!this.options.tsql && this.ahead('LOOP')) return this.loopWith('LOOP');
    if (!this.options.tsql && this.ahead('DO')) return this.loopWith('DO');
    return this.tsqlControl(false);
  }

  /** `WHILE condição DO`, `FOR x IN consulta LOOP` ... `END WHILE`, `END LOOP`. */
  private loopWith(opener: 'LOOP' | 'DO'): Doc {
    const kind = this.word();
    const from = this.i;
    const query = this.nodes.findIndex((_, k) => k > from && ['SELECT', 'WITH'].includes(wordAt(this.nodes, k)));
    const until = this.nodes.findIndex((_, k) => k > from && wordAt(this.nodes, k) === opener);
    let head: Doc;
    if (kind !== 'WHILE' && query > 0 && query < until) {
      const nodes = this.nodes.slice(from, until);
      (nodes[0] as Atom).role = 'keyword';
      markWords(nodes, 'query');
      this.i = until;
      head = group([this.seq(nodes.slice(0, query - from)), indent([line, this.clauses(nodes.slice(query - from), line)]), line, this.keyword()]);
    } else head = this.condition(opener);
    return [head, this.block(words('END')), this.end(opener === 'DO' ? kind : 'LOOP')];
  }

  private repeat(): Doc {
    const out: Doc[] = [this.keyword(), this.block(words('UNTIL'))];
    if (this.word() === 'UNTIL') {
      const from = this.i;
      while (this.i < this.nodes.length && this.word() !== 'END' && !this.stopped()) this.i++;
      const nodes = this.nodes.slice(from, this.i);
      (nodes[0] as Atom).role = 'keyword';
      markWords(nodes, 'query');
      out.push(hard, this.expression(nodes));
    }
    return [out, this.end('REPEAT')];
  }

  private case(): Doc {
    const out: Doc[] = [this.keyword()];
    const from = this.i;
    while (this.i < this.nodes.length && this.word() !== 'WHEN' && !this.stopped()) this.i++;
    const head = this.nodes.slice(from, this.i);
    markWords(head, 'query');
    if (head.length) out.push(' ', ...this.seq(head));
    out.push(indent(this.whens()));
    if (this.word() === 'ELSE') out.push(indent([hard, this.keyword(), this.block(words('END'))]));
    return [out, this.end('CASE')];
  }

  /** DECLARE do PL/pgSQL: as variáveis, até o BEGIN. */
  private declarations(): Doc {
    const head = this.keyword();
    this.declaring = true;
    const body = this.block(words('BEGIN'));
    this.declaring = false;
    return [head, body];
  }

  /** DECLARE ... HANDLER FOR condição comando */
  private handler(): Doc {
    const from = this.i;
    this.i += 3;
    while (this.i < this.nodes.length && !this.stopped() && !(BODY.has(this.word()) && this.word(-1) !== 'FOR')) this.i++;
    const head = this.nodes.slice(from, this.i);
    markWords(head, 'definition');
    const isBlock = this.word() === 'BEGIN';
    this.depth++;
    const body = this.stopped() || this.i >= this.nodes.length ? '' : this.command().doc;
    this.depth--;
    return [this.seq(head), body ? [isBlock ? hard : ' ', body] : ''];
  }

  // --- rotinas ---------------------------------------------------------------------------------------------------------

  /** CREATE FUNCTION, PROCEDURE, TRIGGER ou EVENT: o cabeçalho e, se o corpo não for um texto, os comandos dele. */
  private routine(): { doc: Doc; open?: boolean } | undefined {
    let k = 1;
    let object = '';
    for (; k < 12 && this.i + k < this.nodes.length; k++) {
      const w = this.word(k);
      if (ROUTINES.has(w)) {
        object = w;
        break;
      }
      if (['TABLE', 'VIEW', 'INDEX', 'SCHEMA', 'DATABASE', 'TYPE', 'SEQUENCE', 'ON', 'AS'].includes(w) || w === '' && isParen(this.nodes[this.i + k])) return undefined;
    }
    if (!object) return undefined;
    const from = this.i;
    const at = this.routineBody(from + k, object);
    if (at === undefined) return undefined;
    const tsql = wordAt(this.nodes, at - 1) === 'AS';
    const head = this.nodes.slice(from, tsql ? at - 1 : at);
    (head[0] as Atom).role = 'keyword';
    markWords(head, 'definition');
    this.i = tsql ? at - 1 : at;
    if (tsql) return { doc: [this.header(head), hard, this.keyword()], open: true };
    if (object === 'EVENT') (head[head.length - 1] as Atom).role = 'keyword'; // o DO
    this.depth++;
    const body = this.command().doc;
    this.depth--;
    return { doc: [this.header(head), hard, body] };
  }

  /** Onde começa o corpo da rotina escrito como comandos. */
  private routineBody(from: number, object: string): number | undefined {
    let params = false;
    let row = false;
    for (let k = from; k < this.nodes.length; k++) {
      const n = this.nodes[k]!;
      if (isAtom(n) && (n.up === ';' || n.kind === 'raw' || n.kind === 'delimiter')) return undefined;
      const w = wordAt(this.nodes, k);
      if (w === 'BEGIN') return k;
      if (isParen(n)) params = true;
      if (this.options.tsql) {
        // WITH EXECUTE AS OWNER não é o AS do corpo
        if (w === 'AS' && !['EXECUTE', 'EXEC'].includes(wordAt(this.nodes, k - 1)) && !this.typeFollows(k)) return k + 1 < this.nodes.length ? k + 1 : undefined;
        continue;
      }
      if (w === 'EXECUTE' && object === 'TRIGGER') return undefined;
      if (w === 'ROW') row = true;
      if (w === 'DO' && object === 'EVENT') return k + 1 < this.nodes.length ? k + 1 : undefined;
      if (w === 'RETURN' && object === 'FUNCTION') return k;
      if (((object === 'TRIGGER' && row) || (object === 'PROCEDURE' && params)) && BODY.has(w)) return k;
    }
    return undefined;
  }

  /** `@valor AS INT`, a forma antiga de declarar um parâmetro. */
  private typeFollows(k: number): boolean {
    const prev = this.nodes[k - 1];
    return isAtom(prev) && prev.kind === 'var' && !COMMANDS.has(wordAt(this.nodes, k + 1));
  }

  /** O cabeçalho em uma linha, ou com cada parte em uma: RETURNS, LANGUAGE, FOR EACH ROW... */
  private header(nodes: Node[]): Doc {
    const starts = words('RETURNS LANGUAGE AS BEFORE AFTER INSTEAD FOR EXECUTE WITH SECURITY COMMENT ON');
    const trigger = nodes.some((_, i) => ['TRIGGER', 'EVENT'].includes(wordAt(nodes, i)));
    const parts: Node[][] = [[]];
    for (const [i, n] of nodes.entries()) {
      const w = wordAt(nodes, i);
      const inner = (w === 'ON' && !(trigger && wordAt(nodes, i + 1) === 'SCHEDULE')) || (w === 'WITH' && !this.options.tsql) || isComma(nodes, i - 1) || (w === 'SECURITY' && wordAt(nodes, i - 1) === 'SQL') || (['AS', 'EXECUTE'].includes(w) && ['WITH', 'EXECUTE'].includes(wordAt(nodes, i - 1))) || (w === 'AS' && isAtom(nodes[i - 1]) && (nodes[i - 1] as Atom).kind === 'var');
      if (i > 0 && starts.has(w) && !inner) parts.push([]);
      parts[parts.length - 1]!.push(n);
    }
    // os parâmetros do SQL Server não têm parênteses
    const docs = parts.map((p) => {
      const at = p.findIndex((n) => isAtom(n) && n.kind === 'var');
      return at > 0 && this.options.tsql && p === parts[0] ? group([this.seq(p.slice(0, at)), indent([line, this.items(p.slice(at), (item) => this.seq(item)).map((d, i) => (i ? [line, d] : d))])]) : this.seq(p);
    });
    return group(docs.map((d, i) => (i ? [line, d] : d)));
  }

  // --- comandos sem blocos ---------------------------------------------------------------------------------------------

  /** As peças de um comando: até o `;`, o END do bloco em que ele está ou, no SQL Server, o começo do próximo. */
  private collect(): Node[] {
    const from = this.i;
    while (this.i < this.nodes.length && !this.stopped()) {
      if (this.i > from) {
        const w = this.word();
        if (w === 'END' && this.depth > 0) break;
        if (this.options.tsql && this.depth > 0 && w === 'ELSE') break;
        if (this.options.tsql ? this.startsCommand(from, this.i) : this.apart(from)) break;
      }
      this.i++;
    }
    // comentários em linhas só deles, no fim, são do que vem depois
    let to = this.i;
    while (to > from + 1 && isComment(this.nodes[to - 1]) && !(this.stopped() && !this.isClient())) to--;
    while (to < this.i && (this.nodes[to] as Atom).lines === 0) to++;
    this.i = to;
    return this.nodes.slice(from, to);
  }

  /** Nos outros bancos o `;` é obrigatório, mas quem separa os comandos só com uma linha em branco também quer vê-los separados. */
  private apart(from: number): boolean {
    if (!SEPARABLE.has(this.word())) return false;
    let k = this.i;
    let lines = firstAtom(this.nodes[k]!).lines;
    while (isComment(this.nodes[--k])) lines = Math.max(lines, (this.nodes[k] as Atom).lines);
    return lines > 1 && this.startsCommand(from, this.i);
  }

  private isClient(): boolean {
    const n = this.nodes[this.i];
    return isAtom(n) && (n.kind === 'raw' || n.kind === 'delimiter');
  }

  /** SQL Server: em `at` começa outro comando, e não a continuação do que começou em `from`? */
  private startsCommand(from: number, at: number): boolean {
    const w = wordAt(this.nodes, at);
    if (!w) return false;
    let k = at - 1;
    while (k > from && isComment(this.nodes[k])) k--;
    const prev = this.nodes[k];
    if (isAtom(prev) && (prev.up === ',' || prev.kind === 'op')) return false;
    const before = wordAt(this.nodes, k);
    const first = wordAt(this.nodes, from);
    const next = this.nodes[at + 1];
    const called = isParen(next) && next.open.text === '(';
    const seen = (...list: string[]): boolean => {
      for (let j = from + 1; j < at; j++) if (list.includes(wordAt(this.nodes, j))) return true;
      return false;
    };
    const definition = ['GRANT', 'REVOKE', 'DENY', 'CREATE', 'ALTER'].includes(first);
    const cteOpen = first === 'WITH' && !seen('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE');
    if (before === 'AS' && first !== 'IF') return false;
    switch (w) {
      case 'SELECT':
        if (['UNION', 'ALL', 'EXCEPT', 'INTERSECT', 'FOR', 'GRANT', 'DENY', 'REVOKE', 'QUERY', 'RETURN'].includes(before) || cteOpen || ['EXPLAIN', 'DESCRIBE', 'SUMMARIZE'].includes(first) || (first === 'FROM' && !seen('SELECT'))) return false;
        return !((first === 'INSERT' || (first === 'WITH' && seen('INSERT'))) && !seen('SELECT', 'VALUES', 'EXEC', 'EXECUTE'));
      case 'INSERT':
      case 'UPDATE':
      case 'DELETE':
      case 'MERGE':
        return !called && !cteOpen && !definition && !['FOR', 'ON', 'AFTER', 'OF', 'THEN', 'DO', 'ANALYZE', 'EXPLAIN', 'INNER', 'LEFT', 'RIGHT', 'FULL'].includes(before) && first !== 'MERGE';
      case 'SET':
        if (definition || first === 'MERGE' || ['DELETE', 'UPDATE'].includes(before)) return false;
        return !((first === 'UPDATE' || (first === 'WITH' && seen('UPDATE'))) && !seen('SET'));
      case 'EXEC':
      case 'EXECUTE':
        return !definition && before !== 'WITH' && !(first === 'INSERT' && !seen('SELECT', 'VALUES'));
      case 'IF':
        return !called && !['DROP', 'CREATE', 'ALTER'].includes(first) ? true : called && !['DROP', 'CREATE', 'ALTER'].includes(first) && firstAtom(this.nodes[at]!).lines > 0;
      case 'CREATE':
        return !['GRANT', 'DENY', 'REVOKE'].includes(first);
      case 'ALTER':
      case 'DROP':
        return !definition || (first === 'CREATE' && firstAtom(this.nodes[at]!).lines > 0);
    }
    if (TSQL_ALWAYS.has(w)) return !(isAtom(next) && (next.kind === 'op' || next.up === ','));
    if (w === 'WITH') return firstAtom(this.nodes[at]!).lines > 0 && !called && wordAt(this.nodes, at + 2) === 'AS' && !cteOpen && first !== 'INSERT';
    if (w === 'FETCH' && !['NEXT', 'PRIOR', 'FIRST', 'LAST', 'FROM', 'ABSOLUTE', 'RELATIVE'].includes(wordAt(this.nodes, at + 1))) return false;
    if (w === 'FETCH' && seen('OFFSET')) return false;
    return TSQL_ON_NEW_LINE.has(w) && firstAtom(this.nodes[at]!).lines > 0 && !(definition && ['GRANT', 'REVOKE', 'DENY'].includes(w));
  }

  /** Um comando sem outros dentro. */
  private simple(nodes: Node[]): Doc {
    const at = nodes.findIndex((n) => !isComment(n));
    const start = nodes[at];
    const w = wordAt(nodes, at);
    const next = nodes[at + 1];
    // `x := 1`, `NEW.city = ...`, `itens[1] := 2`: o que parece um comando é o nome de uma variável
    const assigned = isAtom(next) ? /^(?::|\.|.?=|\|\|=)$/.test(next.up) : isParen(next) && next.open.text === '[';
    if (COMMANDS.has(w) && !assigned && !this.declaring) (start as Atom).role = 'keyword';
    const place = this.declaring ? 'columns' : DEFINITIONS.has(w) && !assigned ? 'definition' : 'query';
    // a consulta no fim de um CREATE VIEW ou de um cursor segue as regras de uma consulta
    const tail = place === 'query' && QUERIES.has(w) ? undefined : this.tailQuery(nodes, at + 1);
    markWords(nodes.slice(0, tail), place);
    if (tail !== undefined) markWords(nodes.slice(tail), 'query');
    if (assigned || this.declaring) return this.plain(nodes);
    if (QUERIES.has(w) || startsQuery(nodes)) return this.clauses(nodes, hard);

    if (w === 'ALTER' && wordAt(nodes, at + 1) === 'TABLE') return this.alterTable(nodes.slice(at));
    const object = nodes.slice(at + 1, at + 8).findIndex((n) => isAtom(n) && (ROUTINES.has(n.up) || ['TABLE', 'VIEW', 'INDEX'].includes(n.up)));
    const objectWord = object < 0 ? '' : wordAt(nodes, at + 1 + object);
    if ((w === 'CREATE' || w === 'ALTER') && ROUTINES.has(objectWord)) return this.header(nodes);
    if (w === 'CREATE' && objectWord === 'INDEX') return this.createIndex(nodes);
    if (w === 'CREATE' || (w === 'DECLARE' && nodes.some((_, i) => wordAt(nodes, i) === 'TABLE'))) {
      const table = nodes.findIndex((n, i) => i < 8 && wordAt(nodes, i) === 'TABLE');
      const p = nodes.findIndex((n) => isParen(n) && n.open.text === '(');
      const between = nodes.slice(table + 1, p);
      if (table > 0 && p > 0 && !startsQuery((nodes[p] as Extract<Node, { kind: 'paren' }>).body) && between.every((n, i) => isAtom(n) && (n.kind !== 'word' || !n.role || ['IF', 'NOT', 'EXISTS'].includes(n.up)) && (i === 0 || n.kind !== 'comment'))) {
        return tail === undefined ? this.createTable(nodes, p) : [this.createTable(nodes.slice(0, tail), p), hard, this.clauses(nodes.slice(tail), hard)];
      }
    }
    if (tail !== undefined) {
      const query = this.clauses(nodes.slice(tail), hard);
      const head = this.plain(nodes.slice(0, tail));
      return w === 'CREATE' || w === 'ALTER' ? [head, hard, query] : [head, indent([hard, query])];
    }
    return this.plain(nodes);
  }

  /** A consulta que termina um comando: CREATE VIEW ... AS SELECT, DECLARE ... CURSOR FOR SELECT, RETURN QUERY SELECT. */
  private tailQuery(nodes: Node[], from: number): number | undefined {
    const first = wordAt(nodes, 0);
    for (let i = from; i < nodes.length; i++) {
      const w = wordAt(nodes, i);
      const before = wordAt(nodes, i - 1);
      if (w === 'SELECT' && nodes[i + 1] && (before === 'AS' || !['GRANT', 'REVOKE', 'DENY', 'ALTER'].includes(first)) && !(first === 'CREATE' && !['AS', 'TABLE', 'ALL'].includes(before))) return i;
      if (w === 'FROM' && before === 'AS') return i;
      if (w === 'WITH' && ['AS', 'FOR', 'QUERY', 'RETURN'].includes(before) && startsQuery(nodes.slice(i))) return i;
    }
    return undefined;
  }
}
