import type { Env } from "./env";

const MATCH13_BASE = "https://actions.match13.com/v1";
const PAGE_SIZE = 1000;

interface Match13TeamYear {
  teamNumber: number;
  year: number;
  /** Expected points added above what an average team of that season adds. */
  xp: number;
  /** Rank-derived percentile, 0–100 with the best team at 100. */
  percentile: number;
}

interface Match13YearTeams {
  year: number;
  page: number;
  limit: number;
  total: number;
  /** Null on the last page. */
  nextPage: number | null;
  teams: Match13TeamYear[];
}

const MIN_PRICE = 5;
const MAX_PRICE = 75;

/** <1 so the curve's slope diverges as percentile approaches 1 — most teams are priced
 * close together and only a true handful of elite teams pull away toward MAX_PRICE. */
const TOP_CURVE_EXPONENT = 0.4;

/**
 * Percentile → price, continuous rather than tiered — two teams a hair apart in xP land on
 * different (if nearby) whole-dollar prices instead of being bucketed onto the same number.
 * Still steep at the top so the best teams cost a real share of the cap: with the default
 * $200 cap and 6 roster slots you can afford roughly one elite team plus a solid core, not
 * two superstars.
 */
function priceForPercentile(percentile: number): number {
  const clamped = Math.min(Math.max(percentile, 0), 1);
  const climb = 1 - (1 - clamped) ** TOP_CURVE_EXPONENT;
  return Math.round(MIN_PRICE + (MAX_PRICE - MIN_PRICE) * climb);
}

/** Match13 answers with a `Retry-After` on a 429; otherwise back off exponentially. */
function retryDelayMs(response: Response | null, attempt: number): number {
  const retryAfter = response?.headers.get("Retry-After");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds, 60) * 1000;
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return Math.min(Math.max(date - Date.now(), 0), 60_000);
  }
  return 500 * 2 ** attempt;
}

/** A dropped request shouldn't fail the whole job, and a 429 is a wait, not a failure. */
async function fetchPage(env: Env, year: number, page: number): Promise<Match13YearTeams> {
  let lastError = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    let response: Response | null = null;
    try {
      response = await fetch(`${MATCH13_BASE}/years/${year}/teams?page=${page}&limit=${PAGE_SIZE}`, {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${env.MATCH13_API_KEY}`,
        },
      });
      if (response.ok) return await response.json<Match13YearTeams>();
      lastError = `HTTP ${response.status}`;
      // 401/403 means the key is wrong; retrying can't fix that.
      if (response.status === 401 || response.status === 403) break;
    } catch (error) {
      lastError = error instanceof Error ? error.message : "network error";
    }
    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, retryDelayMs(response, attempt)));
  }
  throw new Error(`Match13 unavailable (${lastError})`);
}

async function writePrices(env: Env, xpYear: number, updatedAt: number, page: Match13TeamYear[]): Promise<number> {
  const statements = page
    .filter((entry) => Number.isFinite(entry.percentile) && Number.isFinite(entry.xp))
    .map((entry) =>
      env.DB.prepare(
        `INSERT INTO team_prices (season_year, team_key, price, xp, source, updated_at)
         VALUES (?, ?, ?, ?, 'match13', ?)
         ON CONFLICT(season_year, team_key) DO UPDATE SET
           price = excluded.price, xp = excluded.xp,
           source = excluded.source, updated_at = excluded.updated_at`,
      ).bind(
        xpYear,
        `frc${entry.teamNumber}`,
        priceForPercentile(entry.percentile / 100),
        entry.xp,
        updatedAt,
      ),
    );

  for (let i = 0; i < statements.length; i += 50) {
    await env.DB.batch(statements.slice(i, i + 50));
  }
  return statements.length;
}

/**
 * Caches final xP from Match13 for `xpYear`, one row per team keyed by that literal year
 * (not a "target season" derived from it) — so a league drafting from prior-season xP and a
 * league drafting from the just-finished season's xP can both have cached prices at once
 * without overwriting each other. See `pricingYearForLeague` for which year applies to which
 * league. Match13 is only read here — never during a draft or in-season scoring — and each
 * page is written as it arrives, so a mid-run outage keeps its progress and re-running just
 * fills in the rest. A completed run then drops rows it didn't touch, so a team that has
 * left the season's data can't keep a stale price from an earlier run (or the Statbotics
 * era) forever.
 */
export async function priceTeamsFromMatch13(env: Env, xpYear: number): Promise<{ priced: number; xpYear: number }> {
  if (!env.MATCH13_API_KEY) {
    throw new Error("MATCH13_API_KEY is not set — add a Match13 API key to the worker secrets");
  }

  const startedAt = Date.now();
  let priced = 0;
  let page = 1;

  for (;;) {
    const data = await fetchPage(env, xpYear, page);
    priced += await writePrices(env, xpYear, startedAt, data.teams);
    if (data.nextPage === null) break;
    // A bad cursor would otherwise loop forever against a rate-limited API; and a run that
    // stopped early must not reach the stale-row cleanup below.
    if (!Number.isInteger(data.nextPage) || data.nextPage <= page) {
      throw new Error(`Match13 returned an invalid next page (${data.nextPage})`);
    }
    page = data.nextPage;
  }

  await env.DB.prepare("DELETE FROM team_prices WHERE season_year = ? AND updated_at < ?")
    .bind(xpYear, startedAt)
    .run();

  return { priced, xpYear };
}
