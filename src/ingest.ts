import { ORIGINS_PER_MESSAGE, USER_AGENT } from './constants';
import { readCruxList } from './crux';
import type { Env, Target, WorkMessage } from './types';

/** Messages per sendBatch call; keeps each call well under the 256 KB batch limit. */
const MESSAGES_PER_SEND = 25;

/** Streams the CrUX list and fans it out to the queue, a batch of sites per message. */
export async function ingest(
  env: Env,
  run: number,
  limit: number,
  onlyNew = false,
): Promise<number> {
  const response = await fetch(env.CRUX_LIST_URL, { headers: { 'user-agent': USER_AGENT } });
  if (!response.ok || !response.body) throw new Error(`CrUX list: HTTP ${response.status}`);
  const gzip = new URL(env.CRUX_LIST_URL).pathname.endsWith('.gz');

  let total = 0;
  let targets: Target[] = [];
  let messages: { body: WorkMessage }[] = [];
  const flush = async (force: boolean) => {
    if (targets.length >= ORIGINS_PER_MESSAGE || (force && targets.length > 0)) {
      messages.push({ body: { type: 'crawl', run, targets, ...(onlyNew && { onlyNew }) } });
      targets = [];
    }
    if (messages.length >= MESSAGES_PER_SEND || (force && messages.length > 0)) {
      await env.QUEUE.sendBatch(messages);
      messages = [];
    }
  };
  for await (const target of readCruxList(response.body, limit, gzip)) {
    targets.push(target);
    total++;
    await flush(false);
  }
  await flush(true);
  await env.CATALOG.getByName('catalog').ingestDone(run, total);
  return total;
}
