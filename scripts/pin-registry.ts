/**
 * Computes the SHA-256 of the canonical policy bundle and writes it into
 * PINNED_REGISTRY.v1 in src/directive-registry.ts.
 */

import fs from 'node:fs/promises';
import { computeRegistryHash } from '../src/directive-registry';

async function main(): Promise<void> {
  const file = 'src/directive-registry.ts';
  const hash = computeRegistryHash();

  const content = await fs.readFile(file, 'utf8');
  const placeholder = "v1: 'REPLACE_WITH_COMPUTED_SHA256_HEX'";

  if (!content.includes(placeholder)) {
    console.error(`placeholder not found in ${file}. Already pinned?`);
    console.error(`computed hash: ${hash}`);
    process.exit(1);
  }

  const updated = content.replace(placeholder, `v1: '${hash}'`);
  await fs.writeFile(file, updated);
  console.log(`Pinned v1 = ${hash}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
