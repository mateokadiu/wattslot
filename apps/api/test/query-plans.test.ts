/**
 * D1's free plan counts every row a query reads, and the cron runs every five minutes. A query
 * on spot_prices or co2_intensity that SQLite can only answer by scanning reads the whole table
 * on every tick, and the tables grow for 400 days. That is how the cron once used most of the
 * daily rows_read limit. These tests record every statement the cron and the status route run,
 * then ask SQLite how it would execute each one.
 */
import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env.ts';
import { runScheduled } from '../src/ingest/run.ts';
import { statusRoutes } from '../src/routes/status.ts';
import { fixtureText } from './fixtures.ts';
import { FIXTURES, type Harness, local, startWorker } from './harness.ts';

let h: Harness;

beforeAll(async () => {
  h = await startWorker();
}, 60_000);

afterAll(async () => {
  await h?.dispose();
});

interface Executed {
  sql: string;
  params: unknown[];
}

interface Recorded {
  real: D1PreparedStatement;
  sql: string;
  params: unknown[];
}

/** Wraps D1 so every statement that runs is recorded with its parameters. */
function recording(db: D1Database, executed: Executed[]): D1Database {
  const wrap = (sql: string, params: unknown[], real: D1PreparedStatement) => {
    const ran = () => executed.push({ sql, params });
    return {
      real,
      sql,
      params,
      bind: (...values: unknown[]) => wrap(sql, values, real.bind(...values)),
      all: () => {
        ran();
        return real.all();
      },
      raw: () => {
        ran();
        return real.raw();
      },
      first: (column?: string) => {
        ran();
        return column === undefined ? real.first() : real.first(column);
      },
      run: () => {
        ran();
        return real.run();
      },
    };
  };
  return {
    prepare: (sql: string) => wrap(sql, [], db.prepare(sql)),
    batch: (statements: Recorded[]) => {
      for (const s of statements) executed.push({ sql: s.sql, params: s.params });
      return db.batch(statements.map((s) => s.real));
    },
  } as unknown as D1Database;
}

/** Energi Data Service from the recorded fixtures; the outage portal reports no incidents. */
const upstream = (async (input: RequestInfo | URL) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname.endsWith('greenpowerdenmark.dk')) return Response.json([]);
  const name = FIXTURES[url.pathname.split('/').pop() ?? ''];
  return name
    ? new Response(fixtureText(name), { headers: { 'content-type': 'application/json' } })
    : new Response('unknown dataset', { status: 404 });
}) as typeof fetch;

const TABLES = /\b(spot_prices|co2_intensity)\b/;
const SCAN = /^SCAN (spot_prices|co2_intensity)\b/;

/** Every full scan of the price or CO₂ tables among the executed statements. */
async function scans(executed: readonly Executed[]): Promise<string[]> {
  const found: string[] = [];
  for (const { sql, params } of executed.filter((e) => TABLES.test(e.sql))) {
    const { results } = await h.db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .bind(...params)
      .all<{ detail: string }>();
    for (const { detail } of results) if (SCAN.test(detail)) found.push(`${detail} in: ${sql}`);
  }
  return found;
}

describe('query plans', () => {
  it('never scans the price or CO₂ tables from the cron', async () => {
    const executed: Executed[] = [];
    const env = { DB: recording(h.db, executed), OUTAGES: 'on' } as unknown as Env;
    // 00:00 on an empty database runs every task but co2_actual, cleanup included; 00:15 runs
    // co2_actual; 13:00 checks today and tomorrow during day-ahead publication.
    for (const hhmm of ['00:00', '00:15', '13:00']) {
      await runScheduled(env, local(hhmm).getTime(), upstream);
    }
    const statements = executed.map((e) => e.sql).join('\n');
    for (const name of ['spot_prices', 'co2_intensity', 'delete from spot_prices']) {
      expect(statements).toContain(name);
    }
    expect(await scans(executed)).toEqual([]);
  });

  it('reads one entry per zone for the status route', async () => {
    const executed: Executed[] = [];
    const response = await statusRoutes.request('/status', {}, { DB: recording(h.db, executed) });
    const body = (await response.json()) as { latestPriceSlot: Record<string, string> };
    // Zones without stored prices (the fixture is Danish only) are left out, as before.
    expect(body.latestPriceSlot).toEqual({
      DK1: '2026-10-28T22:45:00.000Z',
      DK2: '2026-10-28T22:45:00.000Z',
    });
    expect(executed.some((e) => e.sql.includes('spot_prices'))).toBe(true);
    expect(await scans(executed)).toEqual([]);
  });
});
