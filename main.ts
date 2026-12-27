import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runLiveBot } from './src/live.ts';

const here = dirname(fileURLToPath(import.meta.url));
const forceSandbox = (process.env.MAKEFUN_SANDBOX_ONLY ?? '').trim() === '1';
const hasLiveKeys = Boolean(process.env.CT_API_KEY?.trim() && process.env.RACE_COMMIT8?.trim());
const requestedLive = (process.env.RUN_LIVE_BOT ?? '').trim() === '1';
const liveMode = !forceSandbox && (requestedLive || hasLiveKeys);

async function main(): Promise<void> {
  if (liveMode) {
    if (!hasLiveKeys) {
      throw new Error('Live bot mode requires CT_API_KEY and RACE_COMMIT8 (use MAKEFUN_SANDBOX_ONLY=1 for sandbox copy mode)');
    }
    const repoRoot = process.env.BOT_REPO_DIR?.trim() || here;
    await runLiveBot(repoRoot);
    return;
  }

  const botDir =
    process.env.MAKEFUN_BOT_DIR?.trim() || (existsSync('/bot/PREDICTED.json') ? '/bot' : here);
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR?.trim() || '/output';
  const source = join(botDir, 'PREDICTED.json');
  const target = join(outputDir, 'PREDICTED.json');

  mkdirSync(outputDir, { recursive: true });
  copyFileSync(source, target);
  console.log(`Sandbox entrypoint copied ${source} to ${target}`);
}

main().catch((err: unknown) => {
  console.error(`Entrypoint failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
