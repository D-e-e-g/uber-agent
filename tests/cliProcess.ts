import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

// The built CLI as a real subprocess, for the E2E tests (cli-e2e.test.ts):
// real argv, real exit codes, real stdio.

const execFileAsync = promisify(execFile);
export const REPO_ROOT = path.resolve('.');
const CLI_PATH = path.join(REPO_ROOT, 'dist', 'cli.js');
export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Spawn the built CLI and capture its exit code instead of throwing on it.
 * stdin receives stdinText and is then closed, so a command that reads it
 * (chat) sees EOF instead of waiting forever. */
export async function runCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  stdinText = '',
): Promise<CliResult> {
  try {
    const running = execFileAsync('node', [CLI_PATH, ...args], { cwd: REPO_ROOT, env });
    running.child.stdin?.end(stdinText);
    const { stdout, stderr } = await running;
    return { code: 0, stdout, stderr };
  } catch (error: unknown) {
    const failure = error as { code?: number | string; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === 'number' ? failure.code : -1,
      stdout: failure.stdout ?? '',
      // A genuine spawn failure (node ENOENT/EPERM) has no captured stderr;
      // surface its cause so an assertion failure names the real problem
      // instead of an opaque "expected -1 to be 1".
      stderr: failure.stderr ?? String(error),
    };
  }
}

/** process.env minus every LLM credential and model override - the keyless
 * terminal of a fresh machine. */
export function keylessEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.XAI_API_KEY;
  delete env.UBER_AGENT_LLM_MODEL;
  return env;
}

/** Build dist/ from the sources under test; it may be stale or absent. */
export async function buildCli(): Promise<void> {
  await execFileAsync('npx', ['tsc', '-p', 'tsconfig.build.json'], { cwd: REPO_ROOT });
}
