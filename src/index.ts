import { CELL_SIZE, LOST_QUEUE, LOST_SPLIT, OG_HEIGHT, OG_WIDTH } from './constants';
import { crawlBatch } from './crawl';
import { ingest } from './ingest';
import { handleRequest, publishPage } from './site';
import { loadIcons, renderOgImage, renderTile } from './tiles';
import { Timing } from './timing';
import type { Env, WorkMessage } from './types';

export { Catalog } from './catalog';

async function handleMessage(env: Env, message: WorkMessage, timing: Timing): Promise<void> {
  const catalog = env.CATALOG.getByName('catalog');
  switch (message.type) {
    case 'ingest': {
      const total = await ingest(env, message.run, message.limit);
      console.log(JSON.stringify({ event: 'ingested', run: message.run, total }));
      break;
    }
    case 'crawl':
      await crawlBatch(env, message.run, message.targets, timing);
      break;
    case 'tile':
      await renderTile(env, message.sig, message.entries, timing);
      await timing.step('done', () => catalog.tileDone(message.run, message.idx));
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
    case 'icons':
      await moveIcons(env, message.step, message.after ?? '');
      break;
  }
}

/**
 * Moves the icons kept in R2 before the catalog held pixels. `copy` walks the icons the
 * catalog refers to but has no pixels for, reading each from R2; `purge` deletes every
 * icon file. Each step does one portion and queues the next.
 */
async function moveIcons(env: Env, step: 'copy' | 'purge', after: string): Promise<void> {
  if (step === 'copy') {
    const missing = await env.CATALOG.getByName('catalog').missingIcons(after, 200);
    const found = (await loadIcons(env, missing)).filter(Boolean).length;
    const done = missing.length < 200;
    console.log(
      JSON.stringify({ event: 'icons_copied', wanted: missing.length, found, after, done }),
    );
    if (!done) await env.QUEUE.send({ type: 'icons', step, after: missing[missing.length - 1] });
    return;
  }
  const { objects } = await env.BUCKET.list({ prefix: 'icons/', limit: 1000 });
  if (objects.length > 0) await env.BUCKET.delete(objects.map((object) => object.key));
  const done = objects.length < 1000;
  console.log(JSON.stringify({ event: 'icons_purged', deleted: objects.length, done }));
  if (!done) await env.QUEUE.send({ type: 'icons', step });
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
        else {
          // One line per job saying where its time went: `queued_ms` is how long the
          // message sat in the queue before this delivery, the rest is waiting inside it.
          const queued = Date.now() - message.timestamp.getTime();
          const timing = new Timing();
          await handleMessage(env, message.body, timing);
          const body = message.body;
          console.log(
            JSON.stringify({
              event: 'job',
              type: body.type,
              run: 'run' in body ? body.run : undefined,
              size: body.type === 'crawl' ? body.targets.length : undefined,
              attempt: message.attempts,
              queued_ms: queued,
              ...timing.report(),
            }),
          );
        }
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
