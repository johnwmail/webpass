/**
 * Tar.gz extraction utility using fflate
 *
 * Extracts .gpg files from a tar.gz or plain tar archive
 */

import { gunzip, gzipSync } from 'fflate';

export interface TarEntry {
  path: string;
  content: Uint8Array;
}

/**
 * Extract all .gpg files from a tar.gz or plain tar archive
 *
 * @param file - The tar.gz or tar file to extract
 * @returns Array of entries with path and content
 */
export async function extractTarGz(file: File): Promise<TarEntry[]> {
  // Read file as ArrayBuffer
  const arrayBuffer = await file.arrayBuffer();
  const data = new Uint8Array(arrayBuffer);

  // Auto-detect format: gzip (magic bytes 0x1f 0x8b) or plain tar
  let tarData: Uint8Array;
  if (data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b) {
    // Gzip compressed - decompress first
    tarData = await decompressGzip(data);
  } else {
    // Plain tar - use directly
    tarData = data;
  }

  // Parse tar archive
  const entries = parseTar(tarData);

  return entries;
}

/**
 * Decompress gzip data using fflate's gunzip
 */
async function decompressGzip(data: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    gunzip(data, (err, result) => {
      if (err) {
        reject(new Error(`Gzip decompression failed: ${err.message}`));
      } else {
        resolve(result);
      }
    });
  });
}

/**
 * Parse tar archive and extract .gpg files
 * 
 * Tar file format:
 * - 512-byte header per file
 * - Followed by file content (rounded up to 512-byte blocks)
 * - Ends with two 512-byte blocks of zeros
 */
function parseTar(data: Uint8Array): TarEntry[] {
  const entries: TarEntry[] = [];
  const decoder = new TextDecoder();
  let offset = 0;
  let pendingPaxPath: string | null = null;
  let pendingLongName: string | null = null;

  while (offset + 512 <= data.length) {
    // Check for end of archive (two zero blocks)
    if (isZeroBlock(data, offset)) {
      break;
    }

    const header = parseTarHeader(data, offset);
    if (!header) {
      // Invalid header, skip to the next block.
      offset += 512;
      continue;
    }

    const contentStart = offset + 512;
    if (contentStart + header.size > data.length) {
      break;
    }
    const content = data.slice(contentStart, contentStart + header.size);
    const nextOffset = contentStart + Math.ceil(header.size / 512) * 512;
    const typeflag = header.typeflag;

    // PAX extended headers override fields (notably long "path" values) for
    // the following entry. 'g' is a global header.
    if (typeflag === 'x' || typeflag === 'g') {
      const records = parsePaxRecords(content, decoder);
      if (typeflag === 'x' && records.path) {
        pendingPaxPath = records.path;
      }
      offset = nextOffset;
      continue;
    }

    // GNU tar long name (>100 bytes) and long link target. Both store their
    // value in the entry content and apply to the next header.
    if (typeflag === 'L') {
      pendingLongName = decoder.decode(content).replace(/\0+$/, '');
      offset = nextOffset;
      continue;
    }
    if (typeflag === 'K') {
      offset = nextOffset;
      continue;
    }

    // The override belongs to the next regular entry; clear it even for
    // non-regular entries so a directory cannot leak it onto a later file.
    const resolvedName = pendingPaxPath ?? pendingLongName ?? header.name;
    pendingPaxPath = null;
    pendingLongName = null;

    // Regular file only: typeflag '0' or NUL (old tar format).
    const isRegular = typeflag === '0' || typeflag === '\0';
    if (isRegular && header.size > 0 && resolvedName.endsWith('.gpg')) {
      // Clean up path: remove leading ./ and .password-store/ prefix
      const cleanPath = cleanTarPath(resolvedName);

      if (cleanPath) {
        entries.push({
          path: cleanPath,
          content,
        });
      }
    }

    offset = nextOffset;
  }

  return entries;
}

/**
 * Parse PAX extended header records ("<len> <key>=<value>\n").
 */
function parsePaxRecords(data: Uint8Array, decoder: TextDecoder): Record<string, string> {
  const records: Record<string, string> = {};
  let pos = 0;

  while (pos < data.length) {
    let space = pos;
    while (space < data.length && data[space] !== 0x20 && space - pos < 10) {
      space++;
    }
    if (space >= data.length || data[space] !== 0x20) break;

    const lenStr = decoder.decode(data.subarray(pos, space));
    const len = parseInt(lenStr, 10);
    if (!Number.isFinite(len) || len <= 0 || pos + len > data.length) break;

    let record = decoder.decode(data.subarray(space + 1, pos + len));
    if (record.endsWith('\n')) record = record.slice(0, -1);
    const eq = record.indexOf('=');
    if (eq > 0) {
      records[record.slice(0, eq)] = record.slice(eq + 1);
    }
    pos += len;
  }

  return records;
}

/**
 * Parse a 512-byte tar header
 */
function parseTarHeader(data: Uint8Array, offset: number): TarHeader | null {
  if (offset + 512 > data.length) {
    return null;
  }

  const header = data.subarray(offset, offset + 512);

  // Read header fields (all strings are null-terminated)
  const name = readString(header, 0, 100);
  const sizeStr = readString(header, 124, 12);
  const typeByte = header[156];
  const typeflag = typeByte ? String.fromCharCode(typeByte) : '\0';

  // Parse size (octal; base-256 is not used for password-store entries)
  const sizeText = sizeStr.replace(/\0.*$/, '').trim();
  const size = sizeText ? parseInt(sizeText, 8) : 0;
  if (!Number.isFinite(size) || size < 0) {
    return null;
  }

  // ustar stores the leading part of long paths in the prefix field.
  let fullName = name;
  const magic = readString(header, 257, 6);
  if (magic.startsWith('ustar')) {
    const prefix = readString(header, 345, 155);
    if (prefix) {
      fullName = name ? `${prefix}/${name}` : prefix;
    }
  }

  if (!fullName) {
    return null;
  }

  return { name: fullName, size, typeflag };
}

interface TarHeader {
  name: string;
  size: number;
  typeflag: string;
}

/**
 * Read a null-terminated string from a Uint8Array
 */
function readString(data: Uint8Array, start: number, length: number): string {
  let end = start;
  while (end < start + length && data[end] !== 0) {
    end++;
  }
  return new TextDecoder().decode(data.slice(start, end));
}

/**
 * Check if a 512-byte block is all zeros (end of archive marker)
 */
function isZeroBlock(data: Uint8Array, offset: number): boolean {
  if (offset + 512 > data.length) {
    return true;
  }
  
  for (let i = 0; i < 512; i++) {
    if (data[offset + i] !== 0) {
      return false;
    }
  }
  return true;
}

/**
 * Clean tar archive path:
 * - Remove leading ./
 * - Remove .password-store/ prefix
 * - Remove .gpg suffix
 * 
 * Examples:
 * - ".password-store/Email/gmail.com.gpg" → "Email/gmail.com"
 * - "Email/gmail.com.gpg" → "Email/gmail.com"
 * - "./Email/gmail.com.gpg" → "Email/gmail.com"
 */
function cleanTarPath(path: string): string {
  // Remove repeated leading ./
  let clean = path.replace(/^(?:\.\/)+/, '');

  // Remove leading /
  clean = clean.replace(/^\/+/, '');

  // Remove .password-store/ prefix
  clean = clean.replace(/^\.password-store\//, '');

  // Remove .gpg suffix
  clean = clean.replace(/\.gpg$/, '');

  return clean;
}

/**
 * Validate that a file appears to be a valid tar archive (.tar.gz, .tgz, or .tar)
 */
export function isValidTarArchive(file: File): boolean {
  // Check file extension
  const name = file.name.toLowerCase();
  if (!name.endsWith('.tar.gz') && !name.endsWith('.tgz') && !name.endsWith('.tar')) {
    return false;
  }

  // Magic bytes (gzip: 1f 8b) are checked during extraction
  return true;
}

/**
 * Count .gpg files in archive without full extraction (for progress estimation)
 */
export async function countGpgFiles(file: File): Promise<number> {
  try {
    const entries = await extractTarGz(file);
    return entries.length;
  } catch {
    return 0;
  }
}


/**
 * Build a .password-store-compatible tar.gz containing <path>.gpg files.
 */
export function createTarGz(entries: TarEntry[]): Uint8Array {
  const encoder = new TextEncoder();
  const blocks: Uint8Array[] = [];

  for (const entry of entries) {
    const name = entry.path.endsWith('.gpg') ? entry.path : `${entry.path}.gpg`;
    const header = new Uint8Array(512);
    const writeAscii = (offset: number, length: number, value: string) => {
      const bytes = encoder.encode(value);
      header.set(bytes.slice(0, length), offset);
    };
    writeAscii(0, 100, name);
    writeAscii(100, 8, '0000644\0');
    writeAscii(108, 8, '0000000\0');
    writeAscii(116, 8, '0000000\0');
    writeAscii(124, 12, entry.content.length.toString(8).padStart(11, '0') + '\0');
    writeAscii(136, 12, Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0');
    // Checksum field is 8 spaces while computing.
    header.fill(0x20, 148, 156);
    header[156] = 0x30; // '0' regular file
    writeAscii(257, 6, 'ustar\0');
    writeAscii(263, 2, '00');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    writeAscii(148, 8, sum.toString(8).padStart(6, '0') + '\0 ');
    blocks.push(header);
    blocks.push(entry.content);
    const pad = (512 - (entry.content.length % 512)) % 512;
    if (pad) blocks.push(new Uint8Array(pad));
  }
  // Two zero blocks terminate the archive.
  blocks.push(new Uint8Array(1024));

  const total = blocks.reduce((n, b) => n + b.length, 0);
  const tar = new Uint8Array(total);
  let off = 0;
  for (const block of blocks) {
    tar.set(block, off);
    off += block.length;
  }
  return gzipSync(tar);
}
