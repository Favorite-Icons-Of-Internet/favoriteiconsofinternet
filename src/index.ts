import { CELL_SIZE, OG_HEIGHT, OG_WIDTH } from './constants';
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

export default {
  fetch: handleRequest,

  /** Monthly: crawl the top CRAWL_LIMIT origins and rebuild the map. */
  async scheduled(_controller, env) {
    const run = await env.CATALOG.getByName('catalog').startRun(Number(env.CRAWL_LIMIT) || 1000);
    console.log(JSON.stringify({ event: 'run', run: run.id, state: run.state, limit: run.limit }));
  },

  async queue(batch, env) {
    for (const message of batch.messages) {
      try {
        await handleMessage(env, message.body);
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
