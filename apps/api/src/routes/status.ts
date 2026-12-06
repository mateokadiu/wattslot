import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { schema } from '@wattslot/db';
import { isNotNull, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import type { AppEnv } from '../env.ts';
import { TASKS } from '../ingest/schedule.ts';

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

const statusRoute = createRoute({
  method: 'get',
  path: '/status',
  summary: 'Data freshness',
  responses: {
    200: {
      description: 'When each dataset was last ingested, and the latest price slot per zone',
      content: {
        'application/json': {
          schema: z.object({
            tasks: z.array(
              z.object({
                task: z.string(),
                lastSuccessAt: z.string().nullable(),
                nextAttemptAt: z.string().nullable(),
                lastError: z.string().nullable(),
              }),
            ),
            latestPriceSlot: z.record(z.string(), z.string()),
            degradedGridCompanies: z.array(
              z.object({ gln: z.string(), name: z.string(), since: z.string() }),
            ),
          }),
        },
      },
    },
  },
});

export const statusRoutes = new OpenAPIHono<AppEnv>().openapi(statusRoute, async (c) => {
  const db = drizzle(c.env.DB);
  const states = await db.select().from(schema.ingestState);
  // One lookup per zone reads a single primary-key entry each; GROUP BY zone would read them all.
  const p = schema.spotPrices;
  const { code } = schema.priceZones;
  const latest = await db
    .select({
      zone: code,
      slot: sql<number | null>`(select max(${p.slotStartMs}) from ${p} where ${p.zone} = ${code})`,
    })
    .from(schema.priceZones);
  const degraded = await db
    .select({
      gln: schema.gridCompanies.gln,
      name: schema.gridCompanies.name,
      since: schema.gridCompanies.degradedAtMs,
    })
    .from(schema.gridCompanies)
    .where(isNotNull(schema.gridCompanies.degradedAtMs));
  c.header('Cache-Control', 'public, max-age=60');
  return c.json(
    {
      tasks: TASKS.map((task) => {
        const s = states.find((x) => x.task === task);
        return {
          task,
          lastSuccessAt: iso(s?.lastSuccessAtMs ?? null),
          nextAttemptAt: iso(s?.nextAttemptAtMs ?? null),
          lastError: s?.lastError ?? null,
        };
      }),
      latestPriceSlot: Object.fromEntries(
        latest.flatMap((r) => (r.slot === null ? [] : [[r.zone, new Date(r.slot).toISOString()]])),
      ),
      degradedGridCompanies: degraded.map((d) => ({
        gln: d.gln,
        name: d.name,
        since: new Date(d.since ?? 0).toISOString(),
      })),
    },
    200,
  );
});
