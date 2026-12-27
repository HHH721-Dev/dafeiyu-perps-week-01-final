import { createLogger, loadConfig } from './config.ts';
import { HyperliquidFeed, PredictedClient } from './client.ts';
import { TradingEngine } from './engine.ts';

async function sleepOrStop(ms: number, stopped: () => boolean): Promise<void> {
  const deadline = Date.now() + ms;
  while (!stopped() && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(1000, remaining)));
  }
}

export async function runLiveBot(repoRoot = process.cwd()): Promise<void> {
  const config = loadConfig(process.env, repoRoot);
  const logger = createLogger('perps');
  const api = new PredictedClient({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    timeoutMs: config.requestTimeoutMs,
  });
  const feed = new HyperliquidFeed({
    timeoutMs: config.requestTimeoutMs,
    candleCount: config.candleCount,
  });
  const engine = new TradingEngine({ api, feed, config, logger });

  let stopped = false;
  const stop = (): void => {
    stopped = true;
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  logger.info(
    `starting predicted-perps-week-01 bot handle=${config.handle} commit8=${config.commit8} base=${config.baseUrl} symbols=${config.symbols.join(',')} dryRun=${config.dryRun}`,
  );

  while (!stopped) {
    try {
      const report = await engine.runCycle(Date.now());
      logger.info(
        `cycle equity=${report.equity.toFixed(2)} fills=${report.fills} dd=${(report.drawdown * 100).toFixed(2)}% dailyLoss=${(report.dailyLoss * 100).toFixed(2)}% halted=${report.halted} orders=${report.actions.length}`,
      );
    } catch (err) {
      logger.error(`cycle failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (config.once) break;
    await sleepOrStop(config.pollIntervalMs, () => stopped);
  }

  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
  logger.info('stopped');
}
