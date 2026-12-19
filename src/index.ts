import { CELL_SIZE, LOST_QUEUE, LOST_SPLIT, OG_HEIGHT, OG_WIDTH } from './constants';
import { crawlBatch } from './crawl';
import { ingest } from './ingest';
import { handleRequest, publishPage } from './site';
import { renderOgImage, renderTile } from './tiles';
import type { Env, WorkMessage } from './types';

export { Catalog } from './catalog';

async function handleMessage(env: Env, message: WorkMessage): Promise<void> {
  const catalog = env.CATALOG.getByName('catalog');
  switch (message.type) {
    case 'ingest': {
      const total = await ingest(env, message.run, message.limit);
      console.log(JSON.stringify({ event: 'ingested', run: message.run, total }));
      break;
    }
    case 'crawl':
      await crawlBatch(env, message.run, message.targets);
      break;
    case 'tile':
      await renderTile(env, message.sig, message.entries);
      await catalog.tileDone(message.run, message.idx);
      break;
    case 'og': {
      const count = Math.floor(OG_WIDTH / CELL_SIZE) * Math.floor(OG_HEIGHT / CELL_SIZE);
      await renderOgImage(env, await catalog.topIcons(count));
      break;
    }
    case 'page':
      await publishPage(env);
      break;
    case 'gc':
      await env.BUCKET.delete(message.keys);
      break;
  }
}

/**
 * A message the queue gave up on, usually because the Worker ran out of memory while
 * handling it. A list of sites is cut into LOST_SPLIT smaller lists and queued again, so
 * the sites that were fine get crawled and the one that breaks the crawler ends up alone.
 * That one is recorded as failed, which also lets the run finish.
 */
async function handleLost(env: Env, message: WorkMessage): Promise<void> {
  if (message.type !== 'crawl') {
    // Tiles and pages are noticed and redone by the catalog's watchdog.
    console.error(JSON.stringify({ event: 'message_lost', type: message.type }));
    return;
  }
  const { run, targets } = message;
  if (targets.length <= 1) {
    console.error(
      JSON.stringify({ event: 'site_lost', run, domains: targets.map((t) => t.domain) }),
    );
    await env.CATALOG.getByName('catalog').saveResults(
      run,
      targets.map((target) => ({ ...target, status: 'failed', error: 'crawler crashed' })),
    );
    return;
  }
  const size = Math.ceil(targets.length / LOST_SPLIT);
  const parts: WorkMessage[] = [];
  for (let i = 0; i < targets.length; i += size)
    parts.push({ type: 'crawl', run, targets: targets.slice(i, i + size) });
  console.log(
    JSON.stringify({ event: 'batch_split', run, sites: targets.length, parts: parts.length }),
  );
  await env.QUEUE.sendBatch(parts.map((body) => ({ body })));
}

export default {
  fetch: handleRequest,

  /** Monthly: crawl the top CRAWL_LIMIT origins and rebuild the map. */
  async scheduled(_controller, env) {
    const run = await env.CATALOG.getByName('catalog').startRun(Number(env.CRAWL_LIMIT) || 1000);
    console.log(JSON.stringify({ event: 'run', run: run.id, state: run.state, limit: run.limit }));
  },

  async queue(batch, env) {
    const lost = batch.queue === LOST_QUEUE;
    for (const message of batch.messages) {
      try {
        if (lost) await handleLost(env, message.body);
        else await handleMessage(env, message.body);
        message.ack();
      } catch (error) {
        console.error(
          JSON.stringify({
            event: 'message_failed',
            type: message.body.type,
            error: String(error),
          }),
        );
        message.retry({ delaySeconds: 30 });
      }
    }
  },
} satisfies ExportedHandler<Env, WorkMessage>;
