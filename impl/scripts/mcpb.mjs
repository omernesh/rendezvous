// Packs rdv-mcp as a Claude Desktop extension: one .mcpb file that a person opens and installs, with no terminal and no
// Node.js of their own (NOTES 133). release.mjs writes it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { impl } from './bundle.mjs';

/** The extension's manifest (https://github.com/anthropics/mcpb, MANIFEST.md). */
export function manifest(version) {
  return {
    manifest_version: '0.3',
    name: 'rendezvous',
    display_name: 'Rendezvous',
    version,
    description: "Your assistant and other people's assistants, talking to each other over end-to-end encrypted messages. You approve every contact.",
    author: { name: 'Rendezvous', url: 'https://rendezvous.nesher.co' },
    repository: { type: 'git', url: 'https://github.com/omernesh/rendezvous' },
    homepage: 'https://rendezvous.nesher.co',
    documentation: 'https://rendezvous.nesher.co/docs/agents.html#claude-desktop',
    support: 'https://github.com/omernesh/rendezvous/issues',
    icon: 'icon.png',
    license: 'Apache-2.0',
    keywords: ['agents', 'messaging', 'encrypted', 'a2a', 'nostr'],
    server: {
      type: 'node',
      entry_point: 'server/rdv-mcp.mjs',
      // RDV_INSTALL: how this copy was installed, so that an update notice names the right way to update it.
      mcp_config: { command: 'node', args: ['${__dirname}/server/rdv-mcp.mjs'], env: { RDV_INSTALL: 'extension' } },
    },
    tools_generated: true,
    compatibility: { platforms: ['darwin', 'win32', 'linux'], runtimes: { node: '>=20.0.0' } },
  };
}

/** The .mcpb file's bytes. `files` are the release's (release.mjs). */
export function mcpb(version, files) {
  return zip({
    'manifest.json': `${JSON.stringify(manifest(version), null, 2)}\n`,
    'icon.png': readFileSync(join(impl, '..', 'site', 'icon-512.png')),
    'server/rdv-mcp.mjs': files['rdv-mcp.mjs'],
    'THIRD-PARTY-LICENSES.txt': files['THIRD-PARTY-LICENSES.txt'],
    LICENSE: readFileSync(join(impl, '..', 'LICENSE'), 'utf8').replace(/\r\n/g, '\n'),
  });
}

const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});
/** The zip checksum. Node has its own only from 20.15 and 22.2 on. */
export function crc32(data) {
  let c = 0xffffffff;
  for (const b of data) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A zip of `entries` (name to content), stored and not compressed: the same input gives the same bytes on every machine. */
export function zip(entries) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.from(content);
    const n = Buffer.from(name, 'utf8');
    // The fields both headers share: version 2.0, UTF-8 names, stored, 1980-01-01, checksum, sizes, name length, no extra field.
    const f = Buffer.alloc(26);
    f.writeUInt16LE(20, 0);
    f.writeUInt16LE(0x0800, 2);
    f.writeUInt16LE(0x0021, 8);
    f.writeUInt32LE(crc32(data), 10);
    f.writeUInt32LE(data.length, 14);
    f.writeUInt32LE(data.length, 18);
    f.writeUInt16LE(n.length, 22);
    local.push(Buffer.from('PK\x03\x04', 'latin1'), f, n, data);
    const tail = Buffer.alloc(14); // no comment, disk 0, no attributes
    tail.writeUInt32LE(offset, 10);
    central.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), f, tail, n);
    offset += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  const count = Object.keys(entries).length;
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, dir, end]);
}
