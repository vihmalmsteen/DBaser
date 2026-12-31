import { closeSync, openSync, readSync, fstatSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { t } from './i18n';

// ---------------------------------------------------------------------------------------------------------------------
// Nomes das planilhas de um arquivo .xlsx. O .xlsx é um ZIP; as planilhas estão em xl/workbook.xml. Em vez de trazer uma
// biblioteca de ZIP inteira, lê só o diretório central e extrai esse único arquivo.
// ---------------------------------------------------------------------------------------------------------------------

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

function readAt(fd: number, position: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const n = readSync(fd, buf, done, length - done, position + done);
    if (n === 0) break;
    done += n;
  }
  return buf.subarray(0, done);
}

/** Conteúdo de um arquivo dentro do ZIP (descomprime se preciso), ou `undefined` se não existir. */
export function readZipEntry(path: string, entryName: string): Buffer | undefined {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    // O registro de fim do diretório central fica nos últimos 22 bytes + comentário (até 64 KiB).
    const tailLen = Math.min(size, 22 + 0xffff);
    const tail = readAt(fd, size - tailLen, tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD_SIGNATURE) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error(t('not a valid ZIP/XLSX file'));
    const count = tail.readUInt16LE(eocd + 10);
    const dirSize = tail.readUInt32LE(eocd + 12);
    const dirOffset = tail.readUInt32LE(eocd + 16);
    if (dirOffset === 0xffffffff) throw new Error(t('ZIP64 is not supported'));
    const dir = readAt(fd, dirOffset, dirSize);

    let p = 0;
    for (let n = 0; n < count && p + 46 <= dir.length; n++) {
      if (dir.readUInt32LE(p) !== CENTRAL_SIGNATURE) break;
      const method = dir.readUInt16LE(p + 10);
      const compressed = dir.readUInt32LE(p + 20);
      const nameLen = dir.readUInt16LE(p + 28);
      const extraLen = dir.readUInt16LE(p + 30);
      const commentLen = dir.readUInt16LE(p + 32);
      const localOffset = dir.readUInt32LE(p + 42);
      const name = dir.toString('utf8', p + 46, p + 46 + nameLen);
      if (name === entryName) {
        const local = readAt(fd, localOffset, 30);
        if (local.readUInt32LE(0) !== LOCAL_SIGNATURE) throw new Error(t('corrupt ZIP file'));
        const dataStart = localOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
        const raw = readAt(fd, dataStart, compressed);
        if (method === 0) return raw;
        if (method === 8) return inflateRawSync(raw);
        throw new Error(t('compression method {0} is not supported', method));
      }
      p += 46 + nameLen + extraLen + commentLen;
    }
    return undefined;
  } finally {
    closeSync(fd);
  }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s: string) =>
  s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (_m, hex: string, dec: string, name: string) =>
    name ? ENTITIES[name.toLowerCase()]! : String.fromCodePoint(hex ? parseInt(hex, 16) : parseInt(dec, 10)),
  );

/** Nomes das planilhas visíveis, na ordem do arquivo. Planilhas ocultas ficam de fora. */
export function listSheets(path: string): string[] {
  const xml = readZipEntry(path, 'xl/workbook.xml')?.toString('utf8');
  if (!xml) throw new Error(t('xl/workbook.xml not found (is the file really an .xlsx?)'));
  const names: string[] = [];
  for (const m of xml.matchAll(/<(?:\w+:)?sheet\b([^>]*?)\/?>/g)) {
    const attrs = m[1]!;
    const name = /\bname="([^"]*)"/.exec(attrs)?.[1];
    const state = /\bstate="([^"]*)"/.exec(attrs)?.[1];
    if (name !== undefined && (state === undefined || state === 'visible')) names.push(unescapeXml(name));
  }
  return names;
}
