import { Hono } from "hono";
import type { AppContext } from "../lib/context";
import { requireAdmin, requireAuth } from "../lib/context";
import { seasonYear } from "../lib/env";
import { priceTeamsFromMatch13 } from "../lib/match13";
import { syncEventResults, syncEventTeams, syncEvents, syncTeams } from "../lib/sync";

export const adminRoutes = new Hono<AppContext>();

// Every route here spends TBA/Match13 quota, so all of them are admin-only.
adminRoutes.use("*", requireAuth, requireAdmin);

adminRoutes.post("/sync/teams", async (c) => {
  const year = Number.parseInt(c.req.query("year") ?? "", 10) || seasonYear(c.env);
  return c.json({ year, teams: await syncTeams(c.env, year) });
});

adminRoutes.post("/sync/events", async (c) => {
  const year = Number.parseInt(c.req.query("year") ?? "", 10) || seasonYear(c.env);
  return c.json({ year, events: await syncEvents(c.env, year) });
});

/**
 * `year` here is the literal Match13 xP year to cache, not a "target season" — it defaults
 * to last year (the normal preseason-pricing case for in-season leagues). Pass
 * `?year=<current season>` once that season has concluded, to price offseason-event leagues
 * (Chezy Champs, IRI, etc.) from that season's own final xP instead.
 */
adminRoutes.post("/price-teams", async (c) => {
  if (!c.env.MATCH13_API_KEY) {
    return c.json({ error: "MATCH13_API_KEY is not set — add a Match13 API key to the worker secrets" }, 500);
  }
  const year = Number.parseInt(c.req.query("year") ?? "", 10) || seasonYear(c.env) - 1;
  return c.json(await priceTeamsFromMatch13(c.env, year));
});

adminRoutes.post("/sync/event/:eventKey", async (c) => {
  const eventKey = c.req.param("eventKey");
  const teams = await syncEventTeams(c.env, eventKey);
  const results = await syncEventResults(c.env, eventKey);
  return c.json({ eventKey, teams, ...results });
});

adminRoutes.get("/users", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, email, display_name, is_admin, created_at FROM users ORDER BY created_at ASC",
  ).all<{ id: string; email: string; display_name: string; is_admin: number; created_at: number }>();
  return c.json({
    users: results.map((row) => ({
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      isAdmin: row.is_admin === 1,
      createdAt: row.created_at,
    })),
  });
});
