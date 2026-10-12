import { readFile } from 'node:fs/promises';
import path from 'node:path';

// The synthetic RPC bodies under tests/web/fixtures (invented uuids,
// addresses, money, epochs), shared by the schema and bridge suites.

export interface RpcEnvelopeFixture<Data = unknown> {
  status: string;
  data: Data;
}

const FIXTURES_DIR = path.join(import.meta.dirname, 'fixtures');

export async function loadEnvelopeFixture<Data = unknown>(
  name: string,
): Promise<RpcEnvelopeFixture<Data>> {
  return JSON.parse(
    await readFile(path.join(FIXTURES_DIR, name), 'utf8'),
  ) as RpcEnvelopeFixture<Data>;
}
