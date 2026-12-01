// bun run extension:zip [--json]
// Builds, then writes extension/dist/overleaf-zotero-{chrome,firefox}.zip.
// Minimal zip writer (deflate + CRC) so there is no zip dependency.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { deflateRawSync } from "node:zlib";
import { build } from "./build";
import { crc32 } from "./icons";
import { DIST, done, fail } from "./lib";
import { TARGETS } from "./manifest";

function walk(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? walk(p) : [p];
    });
}

export function zipDir(dir: string): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  // Fixed timestamp (1980-01-01) so builds are reproducible.
  const time = 0;
  const date = (0 << 9) | (1 << 5) | 1;
  for (const file of walk(dir)) {
    const name = Buffer.from(relative(dir, file).split("\\").join("/"));
    const data = readFileSync(file);
    const comp = deflateRawSync(data);
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(time, 10);
    lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(time, 12);
    ch.writeUInt16LE(date, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length / 2, 8);
  end.writeUInt16LE(centrals.length / 2, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

if (import.meta.main) {
  try {
    const b = await build();
    const zips: Record<string, string> = {};
    for (const t of TARGETS) {
      const out = join(DIST, `overleaf-zotero-${t}.zip`);
      writeFileSync(out, zipDir(b.dirs[t]!));
      zips[t] = out;
    }
    done(
      { version: b.version, zips, dirs: b.dirs },
      `\u2713 Extension v${b.version}\n  ${zips.chrome}\n  ${zips.firefox}`,
    );
  } catch (e) {
    fail(`Zip failed: ${(e as Error).message}`, "run `bun install --cwd extension`, then `bun run extension:zip`");
  }
}
