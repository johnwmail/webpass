import { describe, it, expect } from 'vitest';
import { gzipSync } from 'fflate';
import { extractTarGz } from './tar';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

function writeAscii(buf: Uint8Array, offset: number, text: string, maxLen: number) {
  for (let i = 0; i < text.length && i < maxLen; i++) {
    buf[offset + i] = text.charCodeAt(i) & 0xff;
  }
}

function setOctal(buf: Uint8Array, offset: number, length: number, value: number) {
  const digits = value.toString(8).padStart(length - 1, '0');
  writeAscii(buf, offset, digits.slice(-(length - 1)), length - 1);
  buf[offset + length - 1] = 0;
}

function tarHeader(opts: {
  name: string;
  size?: number;
  typeflag?: string;
  prefix?: string;
  ustar?: boolean;
}): Uint8Array {
  const { name, size = 0, typeflag = '0', prefix = '', ustar = true } = opts;
  const h = new Uint8Array(512);
  writeAscii(h, 0, name, 100);
  setOctal(h, 100, 8, 0o644);
  setOctal(h, 108, 8, 0);
  setOctal(h, 116, 8, 0);
  setOctal(h, 124, 12, size);
  setOctal(h, 136, 12, 0);
  for (let i = 148; i < 156; i++) h[i] = 0x20;
  h[156] = typeflag.charCodeAt(0);
  if (ustar) {
    writeAscii(h, 257, 'ustar', 5);
    h[262] = 0;
    writeAscii(h, 263, '00', 2);
    if (prefix) writeAscii(h, 345, prefix, 155);
  }
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  writeAscii(h, 148, sum.toString(8).padStart(6, '0'), 6);
  h[154] = 0;
  h[155] = 0x20;
  return h;
}

class TarBuilder {
  private chunks: Uint8Array[] = [];

  private header(opts: Parameters<typeof tarHeader>[0], content?: Uint8Array) {
    const data = content ?? new Uint8Array(0);
    this.chunks.push(tarHeader({ ...opts, size: opts.size ?? data.length }));
    if (data.length > 0) {
      const padded = new Uint8Array(Math.ceil(data.length / 512) * 512);
      padded.set(data);
      this.chunks.push(padded);
    }
    return this;
  }

  dir(name: string) {
    return this.header({ name, typeflag: '5' });
  }

  file(name: string, content: string, opts: { prefix?: string; ustar?: boolean } = {}) {
    return this.header({ name, typeflag: '0', ...opts }, enc(content));
  }

  rawHeader(opts: Parameters<typeof tarHeader>[0], content?: Uint8Array) {
    return this.header(opts, content);
  }

  build(): Uint8Array {
    const end = new Uint8Array(1024);
    const parts = [...this.chunks, end];
    const total = parts.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of parts) {
      out.set(c, pos);
      pos += c.length;
    }
    return out;
  }
}

function paxRecord(key: string, value: string): string {
  const rest = ` ${key}=${value}\n`;
  let len = rest.length + 1;
  while (String(len).length + rest.length !== len) {
    len = String(len).length + rest.length;
  }
  return `${len}${rest}`;
}

const extract = (bytes: Uint8Array, name = 'store.tar') =>
  extractTarGz(new File([bytes as BlobPart], name));

describe('extractTarGz', () => {
  it('keeps a root entry and a folder with the same name', async () => {
    const tar = new TarBuilder()
      .dir('.password-store/')
      .dir('.password-store/infra.team@uinvex.com/')
      .file('.password-store/infra.team@uinvex.com/claude.gpg', 'claude')
      .file('.password-store/infra.team@uinvex.com/infra.team@uinvex.com.gpg', 'self')
      .file('.password-store/infra.team@uinvex.com.gpg', 'root')
      .build();

    const entries = await extract(gzipSync(tar), 'store.tar.gz');
    expect(entries.map((e) => e.path)).toEqual([
      'infra.team@uinvex.com/claude',
      'infra.team@uinvex.com/infra.team@uinvex.com',
      'infra.team@uinvex.com',
    ]);
  });

  it('resolves GNU long names without desyncing the archive', async () => {
    const longName = `.password-store/${'deep/'.repeat(6)}${'a'.repeat(80)}/entry.gpg`;
    const longBytes = enc(longName + '\0');
    const tar = new TarBuilder()
      .rawHeader({ name: '././@LongLink', typeflag: 'L' }, longBytes)
      // Real tar headers truncate the name to 100 bytes, which drops the .gpg suffix here.
      .file(longName.slice(0, 100), 'long-entry')
      .file('.password-store/next.gpg', 'next-entry')
      .build();

    const entries = await extract(tar);
    expect(entries.map((e) => e.path)).toEqual([
      longName.replace(/^\.password-store\//, '').replace(/\.gpg$/, ''),
      'next',
    ]);
    expect(new TextDecoder().decode(entries[0].content)).toBe('long-entry');
    expect(new TextDecoder().decode(entries[1].content)).toBe('next-entry');
  });

  it('uses PAX path records and skips their metadata blocks', async () => {
    const paxPath = `team/${'x'.repeat(90)}/database.gpg`;
    const paxData = enc(
      paxRecord('comment', 'macOS metadata') + paxRecord('path', paxPath)
    );
    const tar = new TarBuilder()
      .rawHeader({ name: 'PaxHeaders/database', typeflag: 'x' }, paxData)
      .file('database.gpg', 'pax-entry')
      .file('.password-store/after.gpg', 'after-entry')
      .build();

    const entries = await extract(tar);
    expect(entries.map((e) => e.path)).toEqual([
      paxPath.replace(/\.gpg$/, ''),
      'after',
    ]);
    expect(new TextDecoder().decode(entries[0].content)).toBe('pax-entry');
  });

  it('joins the ustar prefix field with the file name', async () => {
    const tar = new TarBuilder()
      .file('claude.gpg', 'prefixed', {
        prefix: '.password-store/infra.team@uinvex.com',
      })
      .file('root.gpg', 'root')
      .build();

    const entries = await extract(tar);
    expect(entries.map((e) => e.path)).toEqual([
      'infra.team@uinvex.com/claude',
      'root',
    ]);
  });

  it('ignores non-gpg entries without losing later files', async () => {
    const tar = new TarBuilder()
      .file('.gpg-id', 'ABCDEF')
      .file('.password-store/one.gpg', 'one')
      .file('.password-store/.hidden.gpg', 'hidden')
      .file('.password-store/two.gpg', 'two')
      .build();

    const entries = await extract(tar);
    expect(entries.map((e) => e.path)).toEqual(['one', '.hidden', 'two']);
  });
});
