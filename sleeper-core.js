/* Sleeper Tools shared core: league loading, player values, best lineups, power scores.
   No DOM. Used by power.html and trade.html (and by Node for tests).
   Every network call goes through `net.fetchJson(url)`, so the sample league uses the same code. */
(function (root) {
  "use strict";
  const API = "https://api.sleeper.app/v1";
  const HOSTS = ["https://api.sleeper.com", "https://api.sleeper.app"];
  const POSITIONS = ["QB", "RB", "WR", "TE", "K", "DEF"];
  const SLOT_ACCEPTS = {
    QB: ["QB"], RB: ["RB"], WR: ["WR"], TE: ["TE"], K: ["K"], DEF: ["DEF"],
    FLEX: ["RB", "WR", "TE"], WRRB_FLEX: ["RB", "WR"], REC_FLEX: ["WR", "TE"], SUPER_FLEX: ["QB", "RB", "WR", "TE"],
  };
  // tuning (explained on the pages)
  const DONE_WEIGHT = 0.5;      // weekly rate = 50% points per game so far + 50% projected points per game
  const FULL_GAMES = 6;         // ...once he has this many games; fewer games lean on the projection
  // From the 2027 season on, projections lead longer: points per game ramps to 35% over 8 games for rest of
  // season and trade values, and weekly rankings phase their average in over 6 games (2026 keeps the old blend).
  const BLEND_2027 = { from: 2027, done: 0.35, full: 8, weeklyFull: 6 };
  // default weekly mix (projection share, 0-1): 75/25, and from 2027 the average builds up over the first 6 weeks
  const weeklyDefaultProj = (b, week, done) => {
    const BL = blendFor(b);
    if (!BL.weeklyFull) return WEEKLY_PROJ;
    const weeks = Math.max(0, Math.min(week - 1, done));
    return 1 - (1 - WEEKLY_PROJ) * Math.min(1, weeks / BL.weeklyFull);
  };
  const blendFor = (b) => (+b.season >= BLEND_2027.from ? BLEND_2027 : { done: DONE_WEIGHT, full: FULL_GAMES, weeklyFull: 0 });
  const BYE_CREDIT = 0.8;       // a bye week still counts 80% of a week (small penalty); weeks out count 0
  const WAIVER_RANK = 3;        // replacement level = 3rd best free agent at the position
  const STAR_POWER = 1.5;       // value curve: one great player beats two good ones
  const STREAM_DISCOUNT = { K: 0.5, DEF: 0.5 };   // easy to stream and hard to project: count half
  const ROSTER_WEEKS = 4;       // power rankings: roster score looks this many weeks ahead
  const QUESTIONABLE = 0.78, DOUBTFUL = 0.10;
  /* Sleeper keeps a player's "Out" tag from last week until his team posts the new week's injury report (final report
     about two days before kickoff). Until 48 hours before his next game, "Out" only means he missed last week, so he
     plays OUT_CARRY of the time; after that it is this week's report and means 0. */
  const OUT_CARRY = 0.40;
  function outCarries(nfl, week, sched, now = Date.now()) {
    const g = sched && sched[week] && sched[week][String(nfl || "").toUpperCase()];
    let cut = null;
    if (g && g.kickoff) cut = g.kickoff - 48 * 3600e3;
    else if (g && g.date) cut = Date.parse(g.date + "T17:00:00Z") - 48 * 3600e3;
    if (cut === null) { const d = new Date(now - 6 * 3600e3).getUTCDay(); return d >= 1 && d <= 4; }   // no schedule: Mon-Thu (US time)
    return now < cut;
  }
  const TIERS = [[80, "Thanos"], [67, "Juggernaut"], [53, "Playoff Contender"], [42, "Playoff Hopeful"],
    [30, "Purgatory"], [-Infinity, "Pit of Doom and Despair"]];

  const num = (x, d = 0) => { const v = Number(x); return Number.isFinite(v) ? v : d; };
  const mean = (a) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
  const pstdev = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); };

  /* ---------------- scoring ---------------- */
  // League points from one projections-feed row (same rules as odds_engine.projected_points).
  function projPoints(row, scoring, pos) {
    const stats = (row && row.stats) || {};
    const rec = num(scoring.rec, 1);
    const famKey = rec >= 0.9 ? "pts_ppr" : rec >= 0.4 ? "pts_half_ppr" : "pts_std";
    let family = null;
    for (const k of [famKey, "pts_ppr", "pts_half_ppr", "pts_std"]) { if (k in stats) { family = num(stats[k]); break; } }
    if (family === null) for (const k of [famKey, "pts_ppr", "pts_half_ppr", "pts_std"]) { if (row && k in row) { family = num(row[k]); break; } }
    if (pos === "DEF") return family;
    if (pos === "K") return kickerPoints(stats, scoring, family);
    let calc = 0, found = false;
    for (const [k, w] of Object.entries(scoring)) {
      if (k in stats && typeof w === "number") { calc += num(stats[k]) * w; found = true; }
    }
    if (found && (family === null || calc >= 0.75 * family)) return calc;
    return family;
  }
  /* Kickers in the league's own scoring. Trusted as is (no fallback to Sleeper's standard total), so a
     -4 missed PAT really costs 4. Points per yard work even when the feed has no yardage: made kicks are
     counted at the middle of their distance range (a 40-49 make = 45 yards). Rows with no kicking detail,
     or leagues with no kicking settings, use Sleeper's total. */
  const K_MID = { "0_19": 18, "20_29": 25, "30_39": 35, "40_49": 45, "50p": 53, "50_59": 54, "60p": 61 };
  function kickStatsFor(st) {
    const has = (k) => k in st, n = (k) => num(st[k]), out = { ...st };
    // 50+ in whichever form the league uses
    if (!has("fgm_50p") && (has("fgm_50_59") || has("fgm_60p"))) out.fgm_50p = n("fgm_50_59") + n("fgm_60p");
    if (has("fgm_50p") && !has("fgm_50_59") && !has("fgm_60p")) out.fgm_50_59 = n("fgm_50p");
    if (!has("fgmiss_50p") && (has("fgmiss_50_59") || has("fgmiss_60p"))) out.fgmiss_50p = n("fgmiss_50_59") + n("fgmiss_60p");
    if (has("fgmiss_50p") && !has("fgmiss_50_59") && !has("fgmiss_60p")) out.fgmiss_50_59 = n("fgmiss_50p");
    if (!has("fgm_yds") || !has("fgm_yds_over_30")) {
      let yds = 0, over = 0;
      for (const [r, mid] of Object.entries(K_MID)) {
        if (r === "50_59" || r === "60p") { if (has("fgm_50p")) continue; }
        const m = n("fgm_" + r); yds += m * mid; over += m * Math.max(0, mid - 30);
      }
      if (!has("fgm_yds")) out.fgm_yds = yds;
      if (!has("fgm_yds_over_30")) out.fgm_yds_over_30 = over;
    }
    return out;
  }
  function kickerPoints(stats, scoring, family) {
    if (!Object.keys(scoring).some((k) => /^(fg|xp)/.test(k))) return family;
    if (!Object.keys(stats).some((k) => /^(fg|xp)/.test(k))) return family;
    const st = kickStatsFor(stats);
    let calc = 0;
    for (const [k, w] of Object.entries(scoring)) if (/^(fg|xp)/.test(k) && typeof w === "number" && k in st) calc += num(st[k]) * w;
    return calc;
  }
  function mainPos(info) {
    const fp = (info && (info.fantasy_positions || [])) || [];
    const all = [info && info.position, ...fp].filter(Boolean).map((p) => String(p).toUpperCase());
    return POSITIONS.find((p) => all.includes(p)) || null;
  }
  function startSlots(rosterPositions) {
    return (rosterPositions || []).map((s) => String(s).toUpperCase()).filter((s) => SLOT_ACCEPTS[s]);
  }

  /* ---------------- loading ---------------- */
  /* Sleeper sometimes drops or rate-limits a request when a page asks for many at once (League Analysis and the
     Hall read every week of every season). A dropped request is retried twice, with a short wait, so one hiccup
     can't quietly leave a season out. A timeout or a 404 isn't retried. */
  const liveNet = {
    fetchJson: async (url) => {
      for (let attempt = 0; ; attempt++) {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 30000);
        let res;
        try { res = await fetch(url, { signal: ctl.signal }); }
        catch (e) {
          clearTimeout(timer);
          if (ctl.signal.aborted || attempt >= 2) throw e;
          await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
          continue;
        }
        try {
          if ((res.status === 429 || res.status >= 500) && attempt < 2) { await new Promise((r) => setTimeout(r, 800 * (attempt + 1))); continue; }
          if (!res.ok) throw new Error("HTTP " + res.status);
          return await res.json();
        } finally { clearTimeout(timer); }
      }
    },
  };
  async function firstOk(net, urls, ok) {
    let last = null;
    for (const u of urls) {
      try { const d = await net.fetchJson(u); if (ok(d)) return d; } catch (e) { last = e; }
    }
    throw last || new Error("no data");
  }
  const projUrls = (season, week) => {
    const q = "season_type=regular&order_by=ppr&" + POSITIONS.map((p) => "position%5B%5D=" + p).join("&");
    return HOSTS.map((h) => `${h}/projections/nfl/${season}/${week}?${q}`);
  };

  // say(text, step, total) reports progress; pages show "Step X of Y"
  // a whole season's regular-season totals per player (Sleeper stats feed), or null
  async function loadSeasonTotals(net, season) {
    try {
      const q = "season_type=regular&" + POSITIONS.filter((p) => p !== "K" && p !== "DEF").map((p) => "position%5B%5D=" + p).join("&");
      const rows = await firstOk(net, HOSTS.map((h) => `${h}/stats/nfl/${season}?${q}`), (d) => d && (Array.isArray(d) ? d.length : Object.keys(d).length) > 50);
      return Array.isArray(rows) ? rows : Object.values(rows);
    } catch (e) { return null; }
  }
  async function loadLeague(net, leagueId, say = () => {}) {
    say("Reading your league…", 1, 4);
    const league = await net.fetchJson(`${API}/league/${leagueId}`);
    if (!league || typeof league !== "object" || !league.roster_positions) throw new Error("That league was not found or is not public. Check the league ID.");
    const [users, rosters, state] = await Promise.all([
      net.fetchJson(`${API}/league/${leagueId}/users`), net.fetchJson(`${API}/league/${leagueId}/rosters`),
      net.fetchJson(`${API}/state/nfl`).catch(() => ({})),
    ]);
    const season = String(league.season);
    const st = league.settings || {};
    // Sleeper league type: 0 redraft, 1 keeper, 2 dynasty
    const leagueType = num(st.type, 0);
    const dynasty = leagueType === 2;
    const pws = num(st.playoff_week_start, 15) || 15;
    const regEnd = pws - 1;
    const lastWeek = Math.min(18, pws + Math.max(1, Math.ceil(Math.log2(num(st.playoff_teams, 6) || 6))) - 1);
    const um = {};
    for (const u of users || []) um[u.user_id] = u;
    const teams = (rosters || []).map((r) => {
      const u = um[r.owner_id] || {};
      const s = r.settings || {};
      return {
        rid: r.roster_id, ownerId: r.owner_id, name: (u.metadata && u.metadata.team_name) || u.display_name || `Team ${r.roster_id}`,
        owner: u.display_name || "", avatar: avatarOf(u), players: (r.players || []).map(String), taxi: new Set((r.taxi || []).map(String)),
        reserve: new Set((r.reserve || []).map(String)),
        wins: num(s.wins), losses: num(s.losses), ties: num(s.ties), pf: num(s.fpts) + num(s.fpts_decimal) / 100,
      };
    });
    if (!teams.length) throw new Error("This league has no rosters yet.");
    // weeks played (Sleeper's record also counts the weekly median game in leagues that play one)
    const gp = Math.round(Math.max(...teams.map((t) => t.wins + t.losses + t.ties)) / (st.league_average_match ? 2 : 1));
    // cw = the first week that is not finished (it may be in progress)
    let cw = gp + 1;
    const sameSeason = String(state.season || season) === season;
    if (sameSeason && state.season_type === "regular") cw = Math.max(gp + 1, num(state.week, gp + 1));
    else if (!sameSeason && String(state.season) > season) cw = lastWeek + 1;      // an old season
    else if (sameSeason && state.season_type === "post") cw = lastWeek + 1;
    cw = Math.max(1, Math.min(cw, lastWeek + 1));

    const steps = dynasty ? 5 : 4;
    say("Reading every week's scores…", 2, steps);
    const mWeeks = [];
    for (let w = 1; w <= Math.min(cw, regEnd); w++) mWeeks.push(w);
    const matchups = {};
    await Promise.all(mWeeks.map(async (w) => {
      try { matchups[w] = (await net.fetchJson(`${API}/league/${leagueId}/matchups/${w}`)) || []; } catch (e) { matchups[w] = []; }
    }));

    say("Getting Sleeper projections for the rest of the season…", 3, steps);
    const remaining = [];
    for (let w = cw; w <= lastWeek; w++) remaining.push(w);
    const proj = {}, rowInfo = {};
    const notes = [];
    await Promise.all(remaining.map(async (w) => {
      try {
        let rows = await firstOk(net, projUrls(season, w), (d) => d && (Array.isArray(d) ? d.length : Object.keys(d).length) > 50);
        if (!Array.isArray(rows)) rows = Object.values(rows);
        proj[w] = rows;
        for (const r of rows) { const pid = String(r.player_id || (r.player && r.player.player_id) || ""); if (pid && r.player) rowInfo[pid] = r.player; }
      } catch (e) { proj[w] = null; }
    }));
    const missing = remaining.filter((w) => !proj[w]);
    if (missing.length && missing.length === remaining.length) notes.push("Sleeper projections could not be loaded, so values use points scored so far only.");
    else if (missing.length) notes.push(`Projections were missing for week ${missing.join(", ")}.`);

    let tradedPicks = [], drafts = [], lastRows = null;
    if (dynasty) {
      say("Reading draft picks and last season…", 4, steps);
      [tradedPicks, drafts, lastRows] = await Promise.all([
        net.fetchJson(`${API}/league/${leagueId}/traded_picks`).catch(() => []),
        net.fetchJson(`${API}/league/${leagueId}/drafts`).catch(() => []),
        loadSeasonTotals(net, +season - 1),
      ]);
      if (!lastRows) notes.push(`Last season's stats couldn't be loaded, so dynasty values use this season only.`);
    }

    say("Getting the player list…", steps, steps);
    let db = {};
    try { db = (await net.fetchJson(`${API}/players/nfl`)) || {}; }
    catch (e) { notes.push("Sleeper's player list could not be loaded, so some injury statuses may be missing."); }
    return { leagueId, league, season, leagueType, dynasty, tradedPicks: tradedPicks || [], drafts: drafts || [], lastRows,
      scoring: league.scoring_settings || {}, slots: startSlots(league.roster_positions),
      teams, gp, cw, regEnd, lastWeek, remaining, matchups, proj, db, rowInfo, notes };
  }

  /* ---------------- best lineup ---------------- */
  // pool: [{pts, pos}] ; greedy fill, tightest slots first (exact for the usual Sleeper layouts)
  function bestLineup(pool, slots, repl) {
    const order = slots.slice().sort((a, b) => SLOT_ACCEPTS[a].length - SLOT_ACCEPTS[b].length);
    const left = pool.filter((p) => p.pts > 0).sort((a, b) => b.pts - a.pts);
    let total = 0;
    const used = [];
    for (const s of order) {
      const acc = SLOT_ACCEPTS[s];
      const i = left.findIndex((p) => acc.includes(p.pos));
      const fill = Math.max(...acc.map((a) => num(repl && repl[a])));
      if (i >= 0 && left[i].pts >= fill) { total += left[i].pts; used.push(left[i]); left.splice(i, 1); }
      else total += fill;                         // empty or worse than waivers: grab a free agent
    }
    return { total, used };
  }

  /* ---------------- player values ---------------- */
  function computeValues(b) {
    const { scoring, cw, remaining, matchups, proj, db, rowInfo, teams } = b;
    const gp = b.early || b.gp;           // a week finished after MNF counts as played even before Sleeper's Tuesday update
    const info = (pid) => db[pid] || rowInfo[pid] || {};
    // points scored so far with the league's own scoring (every rostered player, bench included)
    const tot = {}, games = {};
    for (let w = 1; w <= gp; w++) for (const row of matchups[w] || []) {
      for (const [pid, pts] of Object.entries(row.players_points || {})) {
        const v = num(pts);
        if (v !== 0) { tot[pid] = (tot[pid] || 0) + v; games[pid] = (games[pid] || 0) + 1; }
      }
    }
    const livePts = {};
    if (!b.frozen && cw > gp && matchups[cw]) for (const row of matchups[cw]) {      // frozen: ignore games in progress
      for (const [pid, pts] of Object.entries(row.players_points || {})) if (num(pts) !== 0) livePts[pid] = num(pts);
    }
    const owner = {};
    for (const t of teams) for (const pid of t.players) owner[pid] = t.rid;
    const pids = new Set([...Object.keys(owner), ...Object.keys(tot)]);   // includes players since dropped
    const projW = {};
    for (const w of remaining) {
      projW[w] = {};
      for (const r of proj[w] || []) {
        const pid = String(r.player_id || (r.player && r.player.player_id) || "");
        if (!pid) continue;
        const pos = mainPos(info(pid)) || mainPos(r.player) || mainPos(r);
        if (!pos) continue;
        const v = projPoints(r, scoring, pos);
        if (v !== null && v > 0) { projW[w][pid] = v; pids.add(pid); }
      }
    }
    const haveProj = remaining.some((w) => Object.keys(projW[w]).length);
    // which NFL teams play each remaining week (anyone on the team projected) -> bye vs injured
    const teamPlays = {};
    for (const w of remaining) {
      teamPlays[w] = new Set();
      for (const r of proj[w] || []) {
        const pid = String(r.player_id || (r.player && r.player.player_id) || "");
        const tm = r.team || (r.player && r.player.team) || (info(pid) || {}).team;
        if (tm && projW[w][pid] > 0) teamPlays[w].add(String(tm).toUpperCase());
      }
    }
    const players = {};
    for (const pid of pids) {
      const inf = info(pid);
      const pos = mainPos(inf);
      if (!pos) continue;
      const g = games[pid] || 0;
      const ppg = g ? tot[pid] / g : 0;
      const nfl = String(inf.team || (pos === "DEF" ? pid : "")).toUpperCase();
      // each remaining week: played (already this week), bye, out (team plays, he is projected 0) or on
      const status = remaining.map((w) => {
        if (w === cw && livePts[pid] !== undefined) return "played";
        if (!haveProj) return "on";
        if ((projW[w][pid] || 0) > 0) return "on";
        return nfl && teamPlays[w].size > 20 && !teamPlays[w].has(nfl) ? "bye" : "out";
      });
      const onProj = remaining.map((w, i) => (status[i] === "on" ? projW[w][pid] || 0 : 0)).filter((x) => x > 0);
      const projPg = onProj.length ? onProj.reduce((a, x) => a + x, 0) / onProj.length : 0;
      const BL = blendFor(b);
      const wDone = !haveProj ? 1 : g ? BL.done * Math.min(1, g / BL.full) : 0;
      const rate = !haveProj ? ppg : onProj.length ? wDone * ppg + (1 - wDone) * projPg : 0;
      const weekly = status.map((st) => (st === "on" ? rate : 0));
      const counted = status.filter((x) => x !== "played").length;
      const on = status.filter((x) => x === "on").length, byes = status.filter((x) => x === "bye").length;
      const avail = counted ? (on + BYE_CREDIT * byes) / counted : 1;
      const name = inf.full_name || [inf.first_name, inf.last_name].filter(Boolean).join(" ") || (pos === "DEF" ? `${pid} D/ST` : pid);
      players[pid] = { pid, name, pos, nfl: inf.team || (pos === "DEF" ? pid : ""), injury: inf.injury_status || "",
        owner: owner[pid] || null, ppg, games: g, total: tot[pid] || 0, weekly, rate, projPg, avail,
        byeWeeks: remaining.filter((w, i) => status[i] === "bye"), outWeeks: remaining.filter((w, i) => status[i] === "out"),
        ros: weekly.reduce((s, x) => s + x, 0), live: livePts[pid] };
    }
    // replacement level: what you could pick up off waivers right now (avg weekly pts)
    const repl = {};
    for (const pos of POSITIONS) {
      const fa = Object.values(players).filter((p) => p.pos === pos && !p.owner).map((p) => p.rate * p.avail).sort((a, b) => b - a);
      repl[pos] = fa[WAIVER_RANK - 1] || fa[fa.length - 1] || 0;
    }
    let maxRaw = 0;
    for (const p of Object.values(players)) {
      p.vor = Math.max(0, p.rate - repl[p.pos]) * p.avail;   // points above waivers per week, times availability
      p.vor *= STREAM_DISCOUNT[p.pos] || 1;
      maxRaw = Math.max(maxRaw, p.vor);
    }
    for (const p of Object.values(players)) p.value = maxRaw > 0 ? 100 * Math.pow(p.vor / maxRaw, STAR_POWER) : 0;
    // season value: the same scale for what a player was worth this season as a whole, ignoring who is
    // hurt or on bye now. Used to rate the rosters teams had in earlier weeks (score-by-week chart).
    let maxSeason = 0;
    for (const p of Object.values(players)) {
      const r = p.games ? 0.5 * p.ppg + 0.5 * (p.projPg || p.ppg) : p.rate;
      p.seasonVor = Math.max(0, r - repl[p.pos]) * (STREAM_DISCOUNT[p.pos] || 1);
      maxSeason = Math.max(maxSeason, p.seasonVor);
    }
    for (const p of Object.values(players)) p.seasonValue = maxSeason > 0 ? 100 * Math.pow(p.seasonVor / maxSeason, STAR_POWER) : 0;
    // positional ranks by value
    for (const pos of POSITIONS) {
      Object.values(players).filter((p) => p.pos === pos).sort((a, b) => b.value - a.value || b.rate - a.rate).forEach((p, i) => { p.posRank = i + 1; });
    }
    return { players, repl, haveProj };
  }

  // a team's average best starting lineup over the next `weeks` remaining weeks (players: pid list)
  function lineupStrength(b, vals, pids, weeks = ROSTER_WEEKS) {
    const n = Math.min(weeks, b.remaining.length);
    const pool = pids.map((pid) => vals.players[pid]).filter(Boolean);
    if (!n) return bestLineup(pool.map((p) => ({ pts: p.ppg, pos: p.pos })), b.slots, vals.repl).total;
    let s = 0;
    for (let i = 0; i < n; i++) {
      s += bestLineup(pool.map((p) => {
        let pts = p.weekly[i];
        if (i === 0 && b.remaining[0] === b.cw && p.live === undefined) {   // the coming game: injury odds
          const st = String(p.injury).toLowerCase();
          if (st === "questionable") pts *= QUESTIONABLE; else if (st === "doubtful") pts *= DOUBTFUL;
          else if (st === "out") pts = outCarries(p.nfl, b.cw, b.sched) ? (pts || p.rate || p.ppg || 0) * OUT_CARRY : 0;   // last week's tag: 40%
        }
        return { pts, pos: p.pos };
      }), b.slots, vals.repl).total;
    }
    return s / n;
  }

  /* roster strength = trade value of the best starting lineup + a little for bench depth
     (same values as the trade calculator: rest of season, half done / half projected, above waivers) */
  const BENCH_CREDIT = 0.15, BENCH_COUNT = 6;
  function rosterValue(b, vals, pids, key = "value") {
    const pool = pids.map((pid) => vals.players[pid]).filter(Boolean).map((p) => ({ pid: p.pid, pts: p[key] || 0, pos: p.pos }));
    const lu = bestLineup(pool, b.slots, {});
    const used = new Set(lu.used.map((x) => x.pid));
    const bench = pool.filter((x) => !used.has(x.pid)).map((x) => x.pts).sort((a, c) => c - a).slice(0, BENCH_COUNT);
    return lu.total + BENCH_CREDIT * bench.reduce((s2, v) => s2 + v, 0);
  }

  /* ---------------- power rankings ---------------- */
  function zscores(obj) {
    const ids = Object.keys(obj), vals = ids.map((k) => obj[k]);
    const m = mean(vals), s = pstdev(vals);
    const out = {};
    for (const k of ids) out[k] = s > 0 ? (obj[k] - m) / s : 0;
    return out;
  }
  function tierFor(score) { return TIERS.find(([lo]) => score >= lo)[1]; }
  // 40% record, 40% all-play, 20% roster strength, each a z-score against the league; 50 = average
  function powerScores(rows, weights = [0.4, 0.4, 0.2]) {
    const zw = zscores(Object.fromEntries(rows.map((r) => [r.rid, r.winPct])));
    const zp = zscores(Object.fromEntries(rows.map((r) => [r.rid, r.ap])));
    const zr = zscores(Object.fromEntries(rows.map((r) => [r.rid, r.roster])));
    return Object.fromEntries(rows.map((r) => {
      const z = weights[0] * zw[r.rid] + weights[1] * zp[r.rid] + weights[2] * zr[r.rid];
      return [r.rid, { score: (z + 2.5) / 5 * 100, zWin: zw[r.rid], zAll: zp[r.rid], zRoster: zr[r.rid] }];
    }));
  }
  // records + points for through week `upto`, rebuilt from the weekly matchups
  function standingsThrough(b, upto) {
    const out = {};
    for (const t of b.teams) out[t.rid] = { w: 0, l: 0, t: 0, pf: 0 };
    for (let w = 1; w <= upto; w++) {
      const byM = {};
      for (const row of b.matchups[w] || []) {
        if (!(row.roster_id in out)) continue;
        out[row.roster_id].pf += num(row.points);
        if (row.matchup_id != null) (byM[row.matchup_id] = byM[row.matchup_id] || []).push(row);
      }
      for (const pair of Object.values(byM)) {
        if (pair.length !== 2) continue;
        const [a, c] = pair, pa = num(a.points), pc = num(c.points);
        if (pa > pc) { out[a.roster_id].w++; out[c.roster_id].l++; }
        else if (pc > pa) { out[c.roster_id].w++; out[a.roster_id].l++; }
        else { out[a.roster_id].t++; out[c.roster_id].t++; }
      }
      const rows = (b.matchups[w] || []).filter((r) => r.roster_id in out);
      if ((b.league.settings || {}).league_average_match && rows.length > 1) {   // weekly game vs the league median
        const pts = rows.map((r) => num(r.points)).sort((x, y) => x - y), n = pts.length;
        const med = n % 2 ? pts[(n - 1) / 2] : (pts[n / 2 - 1] + pts[n / 2]) / 2;
        for (const r of rows) { const v = num(r.points); if (v > med) out[r.roster_id].w++; else if (v < med) out[r.roster_id].l++; else out[r.roster_id].t++; }
      }
    }
    return out;
  }
  /* Ahead of Sleeper: Sleeper updates records only after the whole week is processed (usually Tuesday
     morning). If every NFL game of the next week is final (ESPN) and every team has points for it, that week
     can be counted now. -> its week number, or 0. */
  // true when every NFL game of regular-season week W is final (ESPN; Sleeper's schedule only has dates)
  async function nflWeekFinal(net, season, W) {
    let d;
    try { d = await net.fetchJson(`https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=${season}&seasontype=2&week=${W}`); }
    catch (e) { return false; }
    const ev = (d && d.events) || [];
    const state = (e) => { const c = (e.competitions || [])[0]; return c && c.status && c.status.type && c.status.type.state; };
    return ev.length > 0 && ev.every((e) => state(e) === "post");     // counts as soon as the last game (usually MNF) is final
  }
  async function earlyFinalWeek(net, b) {
    const W = b.gp + 1;
    const rows = b.matchups[W] || [];
    if (W > b.regEnd || !rows.length) return 0;
    if (b.teams.some((t) => !rows.some((r) => r.roster_id === t.rid && num(r.points) > 0))) return 0;
    return (await nflWeekFinal(net, b.season, W)) ? W : 0;
  }
  /* Sleeper moves to the next week only after it processes the last one (Tuesday or Wednesday). Once every NFL game of
     the current week is final (after Monday night), treat that week as done: "next" becomes the following week and its
     stats count in averages. -> true when it moved. */
  async function settleCurrentWeek(net, b) {
    if (!b || b.cw > b.lastWeek || b.cw < 1) return false;
    if (!(await nflWeekFinal(net, b.season, b.cw))) return false;
    b.cw += 1; b.weekSettledEarly = b.cw - 1;
    return true;
  }
  /* Power Rankings and League Analysis change only once a week is final (after Monday Night Football),
     never during the week. Counts a just-finished week early (ahead of Sleeper's Tuesday update), ignores
     points from games in progress, and starts the rest of the season after the last finished week.
     Returns { done, pending } - the last finished week and the next one still to finish (0 if none). */
  async function settleToFinishedWeek(net, b) {
    b.early = await earlyFinalWeek(net, b);
    b.frozen = true;
    const done = b.early || b.gp;
    if (b.early) { b.remaining = b.remaining.filter((w) => w > b.early); b.cw = Math.max(b.cw, b.early + 1); }
    const pending = done < b.regEnd && b.cw <= b.regEnd ? done + 1 : 0;
    b.done = done; b.pending = pending;
    return { done, pending };
  }
  // Sleeper's official records plus one more finished week (head-to-head, and the weekly median game when the
  // league plays one, as Sleeper would count it)
  function recordWithWeek(b, W) {
    const out = Object.fromEntries(b.teams.map((t) => [t.rid, { w: t.wins, l: t.losses, t: t.ties, pf: t.pf }]));
    const rows = (b.matchups[W] || []).filter((r) => r.roster_id in out);
    const byM = {};
    for (const r of rows) { out[r.roster_id].pf += num(r.points); if (r.matchup_id != null) (byM[r.matchup_id] = byM[r.matchup_id] || []).push(r); }
    for (const pair of Object.values(byM)) {
      if (pair.length !== 2) continue;
      const [a, c] = pair, pa = num(a.points), pc = num(c.points);
      if (pa > pc) { out[a.roster_id].w++; out[c.roster_id].l++; } else if (pc > pa) { out[c.roster_id].w++; out[a.roster_id].l++; } else { out[a.roster_id].t++; out[c.roster_id].t++; }
    }
    if ((b.league.settings || {}).league_average_match && rows.length > 1) {
      const pts = rows.map((r) => num(r.points)).sort((x, y) => x - y), n = pts.length;
      const med = n % 2 ? pts[(n - 1) / 2] : (pts[n / 2 - 1] + pts[n / 2]) / 2;
      for (const r of rows) { const v = num(r.points); if (v > med) out[r.roster_id].w++; else if (v < med) out[r.roster_id].l++; else out[r.roster_id].t++; }
    }
    return out;
  }
  // team picture set in this league, else the manager's Sleeper profile picture
  function avatarOf(u) {
    u = u || {};
    const m = u.metadata && u.metadata.avatar;
    if (m && /^https?:\/\//.test(m)) return m;
    return u.avatar ? `https://sleepercdn.com/avatars/thumbs/${u.avatar}` : "";
  }
  function powerRankings(b, vals) {
    const rosterScore = {};
    for (const t of b.teams) rosterScore[t.rid] = rosterValue(b, vals, t.players.filter((p) => !t.taxi.has(p)));
    const build = (rec, upto) => { const ap = allPlayThrough(b, upto); return b.teams.map((t) => {
      const r = rec[t.rid], g = r.w + r.l + r.t;
      return { rid: t.rid, winPct: g ? (r.w + 0.5 * r.t) / g : 0.5, pf: r.pf, ap: ap[t.rid], roster: rosterScore[t.rid] };
    }); };
    const official = Object.fromEntries(b.teams.map((t) => [t.rid, { w: t.wins, l: t.losses, t: t.ties, pf: t.pf }]));
    const now = b.early ? recordWithWeek(b, b.early) : official;        // b.early: a finished week Sleeper hasn't counted yet
    const nowW = b.early || b.gp, apNow = allPlayThrough(b, nowW);
    const cur = powerScores(build(now, nowW));
    const order = b.teams.slice().sort((x, y) => cur[y.rid].score - cur[x.rid].score);
    let prevRank = null;
    const done = b.early || b.gp;
    if (done >= 2) {
      const prev = powerScores(build(standingsThrough(b, done - 1), done - 1));
      const po = b.teams.slice().sort((x, y) => prev[y.rid].score - prev[x.rid].score);
      prevRank = Object.fromEntries(po.map((t, i) => [t.rid, i + 1]));
    }
    return order.map((t, i) => ({
      rank: i + 1, rid: t.rid, name: t.name, owner: t.owner, avatar: t.avatar || "", wins: now[t.rid].w, losses: now[t.rid].l, ties: now[t.rid].t, pf: now[t.rid].pf, allPct: apNow[t.rid],
      gp: now[t.rid].w + now[t.rid].l + now[t.rid].t, roster: rosterScore[t.rid], ...cur[t.rid], tier: tierFor(cur[t.rid].score),
      move: prevRank ? prevRank[t.rid] - (i + 1) : null,
    }));
  }

  /* Final regular-season power rankings (the current season once week regEnd is done, or any past season).
     Record and points for through the last regular-season week (from the weekly matchups), and each team's
     roster as it stood that week, rated by what its players scored that season: points per game played,
     from Sleeper's weekly player points, at a full-season pace. Movement is against the week before. */
  function finalValues(b) {
    const W = b.regEnd, tot = {}, n = {}, players = {};
    for (let w = 1; w <= W; w++) for (const row of b.matchups[w] || []) {
      for (const [pid, v] of Object.entries(row.players_points || {})) if (num(v) !== 0) { tot[pid] = (tot[pid] || 0) + num(v); n[pid] = (n[pid] || 0) + 1; }
    }
    for (const pid of Object.keys(tot)) {
      const pos = mainPos(b.db[pid] || b.rowInfo[pid] || {});
      if (pos) players[pid] = { pid, pos, fv: (tot[pid] / n[pid]) * W };
    }
    return { players };
  }
  const rosterAt = (b, w, t) => { const row = (b.matchups[w] || []).find((r) => r.roster_id === t.rid); return row && row.players && row.players.length ? row.players.map(String) : t.players; };
  function powerFinal(b) {
    const W = b.regEnd, fv = finalValues(b);
    const build = (w) => {
      const rec = standingsThrough(b, w), ap = allPlayThrough(b, w);
      return { rec, rows: b.teams.map((t) => { const r = rec[t.rid], g = r.w + r.l + r.t;
        return { rid: t.rid, winPct: g ? (r.w + 0.5 * r.t) / g : 0.5, pf: r.pf, ap: ap[t.rid], roster: rosterValue(b, fv, rosterAt(b, w, t), "fv") }; }) };
    };
    const now = build(W), cur = powerScores(now.rows), prev = W >= 2 ? powerScores(build(W - 1).rows) : null;
    const order = b.teams.slice().sort((x, y) => cur[y.rid].score - cur[x.rid].score);
    const prevRank = prev ? Object.fromEntries(b.teams.slice().sort((x, y) => prev[y.rid].score - prev[x.rid].score).map((t, i) => [t.rid, i + 1])) : null;
    const rows = order.map((t, i) => { const r = now.rec[t.rid], rs = now.rows.find((x) => x.rid === t.rid);
      return { rank: i + 1, rid: t.rid, name: t.name, owner: t.owner, avatar: t.avatar || "", wins: r.w, losses: r.l, ties: r.t, pf: r.pf, allPct: rs.ap, gp: r.w + r.l + r.t,
        roster: rs.roster, ...cur[t.rid], tier: tierFor(cur[t.rid].score), move: prevRank ? prevRank[t.rid] - (i + 1) : null }; });
    return { rows, vals: fv, week: W };
  }
  // all-play win rate through week `upto`: each week, every team plays every other team on points
  function allPlayThrough(b, upto) {
    const A = {};
    for (const t of b.teams) A[t.rid] = { w: 0, l: 0, t: 0 };
    for (let w = 1; w <= upto; w++) {
      const rows = (b.matchups[w] || []).filter((r) => r.roster_id in A && r.points != null);
      for (const r of rows) for (const o of rows) {
        if (o === r) continue;
        const a = num(r.points), c = num(o.points);
        if (a > c) A[r.roster_id].w++; else if (a < c) A[r.roster_id].l++; else A[r.roster_id].t++;
      }
    }
    return Object.fromEntries(Object.entries(A).map(([rid, x]) => { const g = x.w + x.l + x.t; return [rid, g ? (x.w + 0.5 * x.t) / g : 0.5]; }));
  }
  // the regular season is over for this league (every regular-season week has been played)
  const regularSeasonDone = (b) => (b.early || b.gp) >= b.regEnd || b.cw > b.lastWeek;
  // power score for every week played: that week's record and points for, plus the roster the team
  // actually had that week (from Sleeper's weekly matchups), rated by what each player has done and
  // is projected to do. The last week is replaced by the current rankings so the line ends on today's score.
  function powerHistory(b, vals, current, key = "seasonValue", lastWeek) {
    const weeks = [], series = {}, ranks = {};
    for (const t of b.teams) { series[t.rid] = []; ranks[t.rid] = []; }
    const last = Math.min(lastWeek || b.early || b.gp, b.regEnd);
    for (let w = 1; w <= last; w++) {
      let sc;
      if (w === last && current) sc = Object.fromEntries(current.map((r) => [r.rid, r.score]));
      else {
        const rec = standingsThrough(b, w), ap = allPlayThrough(b, w);
        const rosterAt = {};
        for (const row of b.matchups[w] || []) rosterAt[row.roster_id] = (row.players || []).map(String);
        const rows = b.teams.map((t) => {
          const r = rec[t.rid], g = r.w + r.l + r.t;
          return { rid: t.rid, winPct: g ? (r.w + 0.5 * r.t) / g : 0.5, pf: r.pf, ap: ap[t.rid], roster: rosterValue(b, vals, rosterAt[t.rid] || t.players, key) };
        });
        const ps = powerScores(rows);
        sc = Object.fromEntries(rows.map((r) => [r.rid, ps[r.rid].score]));
      }
      weeks.push(w);
      const order = Object.keys(sc).sort((x, y) => sc[y] - sc[x]);
      for (const t of b.teams) { series[t.rid].push(sc[t.rid]); ranks[t.rid].push(order.indexOf(String(t.rid)) + 1); }
    }
    return { weeks, series, ranks };
  }

  /* ---------------- dynasty: age-adjusted multi-season values + draft picks ----------------
     Production relative to a player's peak, by position and age (RBs fall off first, QBs last). */
  const AGE_CURVE = {
    // production relative to peak; after the listed decline years each extra year multiplies by `tail`.
    // Running backs fall off a cliff around 28-30, receivers and tight ends later and softer, QBs last.
    QB: { up: { 21: 0.75, 22: 0.85, 23: 0.93 }, peak: [24, 33], down: [0.92, 0.84, 0.75, 0.65, 0.55], tail: 0.8 },
    RB: { up: { 21: 0.95 }, peak: [22, 26], down: [0.85, 0.7, 0.55, 0.4, 0.28], tail: 0.7 },
    WR: { up: { 21: 0.85, 22: 0.93 }, peak: [23, 28], down: [0.9, 0.78, 0.65, 0.52, 0.4], tail: 0.75 },
    TE: { up: { 21: 0.7, 22: 0.8, 23: 0.9 }, peak: [24, 29], down: [0.88, 0.75, 0.62, 0.5, 0.38], tail: 0.75 },
  };
  // weight of each of the next five seasons (later seasons are less certain). Five seasons is long enough for
  // youth to matter: a 23-year-old gets five peak years, a 30-year-old running back maybe one or two.
  const FUTURE_SEASONS = [0.85, 0.7, 0.55, 0.4, 0.3];
  const LAST_SEASON_WEIGHT = 0.4;           // production = 60% this season + 40% last season (more when he's barely played)
  const MIN_LAST_GAMES = 4;
  const MAX_GROWTH = 1.3;                   // a young player's future seasons can count at most 30% above his current level
  const PICK_YEAR_DISCOUNT = 0.9;           // each extra year until a pick is used
  function ageFactor(pos, age) {
    const c = AGE_CURVE[pos];
    if (!c || !age) return 1;
    const a = Math.round(age);
    if (a >= c.peak[0] && a <= c.peak[1]) return 1;
    if (a < c.peak[0]) return c.up[a] || 0.65;
    const k = a - c.peak[1] - 1;
    return k < c.down.length ? c.down[k] : c.down[c.down.length - 1] * Math.pow(c.tail || 0.8, k - c.down.length + 1);
  }
  function playerAge(info) {
    if (info && Number.isFinite(+info.age) && +info.age > 15) return +info.age;
    if (info && info.birth_date) { const d = new Date(info.birth_date); if (!isNaN(d)) return (Date.now() - d) / 31557600000; }
    return null;
  }
  const ordinal = (n) => n + (["th", "st", "nd", "rd"][(n % 100 - 20) % 10] || ["th", "st", "nd", "rd"][n % 100] || "th");

  // returns a values object shaped like computeValues' (players, repl) with dynasty values, plus picks
  function computeDynasty(b, vals, powerRows) {
    const info = (pid) => b.db[pid] || b.rowInfo[pid] || {};
    const remW = b.remaining.length;
    // last season's points per game with this league's scoring
    const last = {};
    for (const r of b.lastRows || []) {
      const pid = String(r.player_id || (r.player && r.player.player_id) || "");
      const pos = mainPos(info(pid)) || mainPos(r.player) || mainPos(r);
      const gp = num((r.stats || {}).gp);
      if (!pid || !pos || gp < MIN_LAST_GAMES) continue;
      const pts = num(projPoints(r, b.scoring, pos));
      last[pid] = { ppg: pts / gp, gp };
    }
    const players = {};
    let maxRaw = 0;
    for (const p of Object.values(vals.players)) {
      const age = playerAge(info(p.pid));
      const now = Math.max(0.3, ageFactor(p.pos, age));
      let future = 0;
      FUTURE_SEASONS.forEach((w, k) => { future += w * Math.min(MAX_GROWTH, ageFactor(p.pos, age ? age + k + 1 : null) / now); });
      // production: this season (points so far + projection), blended with last season when he played enough
      const thisRate = p.games ? 0.5 * p.ppg + 0.5 * (p.projPg || p.ppg) : p.rate;
      const L = last[p.pid];
      const wLast = !L ? 0 : p.games >= 6 ? LAST_SEASON_WEIGHT : LAST_SEASON_WEIGHT + (1 - LAST_SEASON_WEIGHT) * (1 - p.games / 6) * 0.75;
      const prodRate = L ? (1 - wLast) * thisRate + wLast * L.ppg : thisRate;
      const dynVor = Math.max(0, prodRate - (vals.repl[p.pos] || 0)) * (STREAM_DISCOUNT[p.pos] || 1);
      const raw = p.vor * remW + dynVor * 17 * future;
      players[p.pid] = { ...p, age, redraftValue: p.value, dynRaw: raw, lastPpg: L ? L.ppg : null, prodRate };
      maxRaw = Math.max(maxRaw, raw);
    }
    for (const p of Object.values(players)) p.value = maxRaw > 0 ? 100 * Math.pow(p.dynRaw / maxRaw, STAR_POWER) : 0;
    for (const pos of POSITIONS) Object.values(players).filter((p) => p.pos === pos).sort((a, c) => c.value - a.value).forEach((p, i) => { p.posRank = i + 1; });

    // ---- draft picks ----
    const N = b.teams.length, cur = +b.season;
    const drafts = (b.drafts || []).slice().sort((x, y) => +y.season - +x.season);
    const pending = drafts.find((d) => String(d.season) === String(cur) && d.status !== "complete");
    const rounds = num((drafts[0] && drafts[0].settings && drafts[0].settings.rounds) || (b.league.settings || {}).draft_rounds, 4) || 4;
    const seasons = (pending ? [cur] : []).concat([cur + 1, cur + 2, cur + 3]);
    // asset value ladder: the league's players by value, best first
    const ladder = Object.values(players).map((p) => p.value).sort((a, c) => c - a);
    const valueAtRank = (r) => {                                   // r is 1-based and can be fractional
      const i = Math.max(0, r - 1), lo = Math.floor(i), hi = Math.min(ladder.length - 1, lo + 1);
      if (lo >= ladder.length) return 0;
      return ladder[lo] + (ladder[hi] - ladder[lo]) * (i - lo);
    };
    // a pick is worth about the league's Nth most valuable player: early 1st ~ a top-15 asset
    const pickValue = (round, slot) => valueAtRank(N + 3.2 * ((round - 1) * N + slot));
    const rankOf = {};
    (powerRows || []).forEach((r) => { rankOf[r.rid] = r.rank; });
    const mid = (N + 1) / 2;
    const orderSlot = {};
    if (pending && pending.draft_order) {
      for (const t of b.teams) { const sl = pending.draft_order[t.ownerId]; if (sl) orderSlot[t.rid] = +sl; }
    }
    const owner = {};
    for (const tp of b.tradedPicks || []) owner[`${tp.season}:${tp.round}:${tp.roster_id}`] = tp.owner_id;
    const teamName = (rid) => (b.teams.find((t) => t.rid === rid) || {}).name || `Team ${rid}`;
    const teamPicks = {};
    for (const t of b.teams) teamPicks[t.rid] = [];
    for (const season of seasons) {
      const yearsOut = season - cur;
      for (let round = 1; round <= rounds; round++) {
        for (const t of b.teams) {
          const orig = t.rid;
          const own = owner[`${season}:${round}:${orig}`] != null ? +owner[`${season}:${round}:${orig}`] : orig;
          if (!(own in teamPicks)) continue;
          let slot, slotKnown = false;
          if (yearsOut <= 0 && orderSlot[orig]) { slot = orderSlot[orig]; slotKnown = true; }
          else if (yearsOut <= 1 && rankOf[orig]) slot = 0.6 * (N + 1 - rankOf[orig]) + 0.4 * mid;   // weaker team, earlier pick
          else slot = mid;
          const value = pickValue(round, slot) * Math.pow(PICK_YEAR_DISCOUNT, Math.max(0, yearsOut - 1));
          const pid = `pick:${season}:${round}:${orig}`;
          const label = slotKnown ? `${season} ${round}.${String(slot).padStart(2, "0")}` : `${season} ${ordinal(round)}`;
          players[pid] = { pid, name: label, pos: "PICK", nfl: "", injury: "", owner: own, orig, season, round, slot, slotKnown,
            from: orig !== own ? teamName(orig) : null, value, ppg: 0, games: 0, ros: 0, projPg: 0, rate: 0, weekly: [], byeWeeks: [] };
          teamPicks[own].push(pid);
        }
      }
    }
    for (const rid in teamPicks) teamPicks[rid].sort((x, y) => players[x].season - players[y].season || players[x].round - players[y].round || players[y].value - players[x].value);
    return { players, repl: vals.repl, haveProj: vals.haveProj, dynasty: true, teamPicks, seasons, rounds };
  }

  /* ---------------- dynasty rankings ----------------
     Players by dynasty value (computeDynasty: age curve + this and last season's production), plus generic
     draft picks: early / mid / late 1st, 2nd and 3rd for the next three rookie drafts. Once this season's
     rookie draft is done, the next year rolls on (2027-2029 now; 2028-2030 after the 2027 draft). */
  async function ensureDynastyInputs(net, b) {
    if (b.dynastyInputs) return;
    const jobs = [];
    if (!b.lastRows) jobs.push(loadSeasonTotals(net, +b.season - 1).then((r) => { b.lastRows = r; }).catch(() => {}));
    if (!b.drafts || !b.drafts.length) jobs.push(net.fetchJson(`${API}/league/${b.leagueId}/drafts`).then((d) => { b.drafts = d || []; }).catch(() => {}));
    await Promise.all(jobs);
    b.dynastyInputs = true;
  }
  function dynastyRankings(b, vals) {
    const D = computeDynasty(b, vals || computeValues(b), null);
    const owner = {};
    for (const t of b.teams) for (const pid of t.players) owner[pid] = t;
    const rows = Object.values(D.players).filter((p) => POSITIONS.includes(p.pos) && SOS_POS.includes(p.pos)).map((p) => {
      const t = owner[p.pid];
      return { pid: p.pid, pos: p.pos, name: p.name, nfl: p.nfl, injury: p.injury, age: p.age, value: p.value, ppg: p.games ? p.ppg : null, games: p.games,
        lastPpg: p.lastPpg, ownerRid: t ? t.rid : null, ownerName: t ? t.name : "" };
    }).filter((r) => r.value > 0 || r.ownerRid);
    rows.sort((a, c) => c.value - a.value);
    const cnt = {};
    let flex = 0;
    rows.forEach((r, i) => { r.overall = i + 1; r.posRank = cnt[r.pos] = (cnt[r.pos] || 0) + 1; if (r.pos !== "QB") r.flexRank = ++flex; });
    // generic picks, valued the same way as the Trade Calculator's
    const N = b.teams.length, cur = +b.season;
    const done = (b.drafts || []).some((d) => String(d.season) === String(cur) && d.status === "complete");
    const pendingNow = (b.drafts || []).some((d) => String(d.season) === String(cur) && d.status !== "complete");
    const first = pendingNow && !done ? cur : cur + 1;
    const years = [first, first + 1, first + 2];
    const ladder = rows.map((r) => r.value);
    const valueAtRank = (r) => {
      const i = Math.max(0, r - 1), lo = Math.floor(i), hi = Math.min(ladder.length - 1, lo + 1);
      if (lo >= ladder.length) return 0;
      return ladder[lo] + (ladder[hi] - ladder[lo]) * (i - lo);
    };
    const early = (N / 3 + 1) / 2, mid = (N + 1) / 2, late = N + 1 - early;
    const picks = [];
    years.forEach((season, k) => {
      for (let round = 1; round <= 3; round++) {
        for (const [tier, slot] of [["Early", early], ["Mid", mid], ["Late", late]]) {
          const value = valueAtRank(N + 3.2 * ((round - 1) * N + slot)) * Math.pow(PICK_YEAR_DISCOUNT, k);
          picks.push({ pid: `gpick:${season}:${round}:${tier}`, pos: "PICK", name: `${season} ${tier} ${ordinal(round)}`, season, round, tier, value });
        }
      }
    });
    picks.sort((a, c) => c.value - a.value || a.season - c.season);
    picks.forEach((p, i) => {
      p.posRank = i + 1;
      const near = rows.reduce((best, r) => (!best || Math.abs(r.value - p.value) < Math.abs(best.value - p.value) ? r : best), null);
      p.similar = near ? `${near.name} (${near.pos}${near.posRank})` : "";
    });
    return { rows, picks, years };
  }

  /* ---------------- weekly rankings ----------------
     score = 75% (adjustable: o.projWeight) Sleeper's projection for that week + 25% form (season average, or average of his last
     few games), both scored with the league's settings. Form only uses games before the chosen week. */
  const WEEKLY_PROJ = 0.75, RECENT_GAMES = 3;
  const WEEKLY_POS = ["QB", "RB", "WR", "TE"];
  const statUrls = (season, week) => {
    const q = "season_type=regular&" + POSITIONS.map((p) => "position%5B%5D=" + p).join("&");
    return HOSTS.map((h) => `${h}/stats/nfl/${season}/${week}?${q}`);
  };
  // raw rows from Sleeper's projections or stats feed for one week (null if it can't be read)
  async function loadWeekRows(net, season, week, kind = "projections") {
    try {
      const urls = kind === "stats" ? statUrls(season, week) : projUrls(season, week);
      let rows = await firstOk(net, urls, (d) => d && (Array.isArray(d) ? d.length : Object.keys(d).length) > (kind === "stats" ? 0 : 50));
      if (!Array.isArray(rows)) rows = Object.entries(rows).map(([pid, r]) => (r && r.player_id ? r : { player_id: pid, stats: r }));
      return rows;
    } catch (e) { return null; }
  }
  const rowPid = (r) => String(r.player_id || (r.player && r.player.player_id) || "");
  // { pid: {pts, played} } for one finished week: from the stats feed, or the league's matchups if that is missing
  function weekPoints(b, rows, w) {
    const out = {};
    const info = (pid) => b.db[pid] || b.rowInfo[pid] || {};
    if (rows && rows.length) {
      for (const r of rows) {
        const pid = rowPid(r);
        if (!pid) continue;
        const pos = mainPos(info(pid)) || mainPos(r.player) || mainPos(r);
        if (!pos) continue;
        const v = num(projPoints(r, b.scoring, pos));
        const st = r.stats || {};
        const played = "gp" in st ? num(st.gp) > 0 : v !== 0;
        if (played || v !== 0) out[pid] = { pts: v, played };
      }
      return out;
    }
    for (const row of b.matchups[w] || []) {
      for (const [pid, pts] of Object.entries(row.players_points || {})) if (num(pts) !== 0) out[pid] = { pts: num(pts), played: true };
    }
    return out;
  }
  /* o: { week, projRows, points: {w: weekPoints}, done (last finished week), form: "season"|"recent", recent, projWeight (0-1) } */
  function weeklyRankings(b, o) {
    const info = (pid) => b.db[pid] || b.rowInfo[pid] || {};
    const form = o.form === "recent" ? "recent" : "season";
    const recentN = o.recent || RECENT_GAMES;
    const pw = Number.isFinite(o.projWeight) ? Math.min(1, Math.max(0, o.projWeight)) : WEEKLY_PROJ;
    const owner = {};
    for (const t of b.teams) for (const pid of t.players) owner[pid] = t;
    const proj = {}, opp = {}, rowPl = {}, teamPlays = new Set();
    for (const r of o.projRows || []) {
      const pid = rowPid(r);
      if (!pid) continue;
      const pos = mainPos(info(pid)) || mainPos(r.player) || mainPos(r);
      if (!WEEKLY_POS.includes(pos)) continue;
      const v = num(projPoints(r, b.scoring, pos));
      rowPl[pid] = r.player || {};
      if (r.opponent) opp[pid] = String(r.opponent);
      if (v > 0) { proj[pid] = v; const tm = r.team || (r.player && r.player.team) || info(pid).team; if (tm) teamPlays.add(String(tm).toUpperCase()); }
    }
    const histTo = Math.min(o.week - 1, o.done);
    const result = o.week <= o.done ? "final" : o.week === o.done + 1 && o.points[o.week] ? "live" : null;
    const pids = new Set(Object.keys(proj));
    for (const pid of Object.keys(owner)) pids.add(pid);       // rostered players on bye / out still show for their team
    const rows = [];
    const teamGames = {};                              // games each NFL team has played before the chosen week
    for (let w = 1; w <= histTo; w++) {
      const seen = new Set();
      for (const [pid, g] of Object.entries(o.points[w] || {})) if (g.played) { const t = String((info(pid) || {}).team || "").toUpperCase(); if (t) seen.add(t); }
      for (const t of seen) teamGames[t] = (teamGames[t] || 0) + 1;
    }
    for (const pid of pids) {
      const inf = Object.keys(info(pid)).length ? info(pid) : rowPl[pid] || {};
      const pos = mainPos(inf);
      if (!WEEKLY_POS.includes(pos)) continue;
      const games = [];
      for (let w = 1; w <= histTo; w++) { const g = o.points[w] && o.points[w][pid]; if (g && g.played) games.push(g.pts); }
      const seasonAvg = games.length ? mean(games) : null;
      const recent = games.slice(-recentN);
      const recentAvg = recent.length ? mean(recent) : null;
      const formAvg = form === "recent" ? recentAvg : seasonAvg;
      const p = proj[pid] || 0;
      const nfl = String(inf.team || "").toUpperCase();
      const playing = p > 0;
      // 2027+: the page's default mix already ramps by week; a player who missed games gets a share of it
      // (games he played / games his NFL team played, up to 6), so a short sample counts less. Byes don't count.
      const wf = blendFor(b).weeklyFull;
      const avail = Math.min(wf, teamGames[String(inf.team || "").toUpperCase()] || games.length || 1);
      const wForm = formAvg === null ? 0 : (1 - pw) * (wf ? Math.min(1, games.length / avail) : 1);
      const score = playing ? (1 - wForm) * p + wForm * formAvg : 0;
      const t = owner[pid];
      const act = result && o.points[o.week] ? o.points[o.week][pid] : null;
      rows.push({ pid, pos, name: inf.full_name || [inf.first_name, inf.last_name].filter(Boolean).join(" ") || pid, nfl: inf.team || "",
        opp: opp[pid] || "", injury: inf.injury_status || "", proj: p, seasonAvg, recentAvg, form: formAvg, games: games.length, hist: games, score, playing,
        status: playing ? "on" : nfl && teamPlays.size > 20 && !teamPlays.has(nfl) ? "bye" : "out",
        ownerRid: t ? t.rid : null, ownerName: t ? t.name : "", actual: act ? act.pts : result === "final" ? 0 : null,
        played: result === "final" || !!(result === "live" && act && act.played) });   // his game this week is over
    }
    // optional per-player multiplier (weather): keeps the raw score and re-ranks on the adjusted one
    if (typeof o.scoreAdj === "function") for (const r of rows) {
      const m = r.playing ? o.scoreAdj(r) : null;
      if (m && m.factor !== 1) { r.rawScore = r.score; r.score *= m.factor; r.adj = m; }
    }
    rows.sort((a, c) => c.score - a.score || c.proj - a.proj);
    const cnt = {};
    let flex = 0;
    for (const r of rows) {
      if (!r.playing) continue;
      r.posRank = cnt[r.pos] = (cnt[r.pos] || 0) + 1;
      if (r.pos !== "QB") r.flexRank = ++flex;
    }
    // where each player actually finished that week (finished weeks only)
    if (result === "final") {
      const fin = {};
      rows.filter((r) => r.actual !== null).slice().sort((a, c) => c.actual - a.actual).forEach((r) => { r.actualRank = fin[r.pos] = (fin[r.pos] || 0) + 1; });
    }
    return { rows, result, form, recentN, histTo, projWeight: pw };
  }

  /* ---------------- kicker rankings (weekly) ----------------
     A 0-100 score, not a projection. Each piece is compared with every kicker playing that week (a z-score),
     then weighted. The weights and the pieces come from the league's own kicking settings:
       - what's left (about 45%), split between Sleeper's projection and his real stats (average points, your scoring;
         season or last 3 games): 50/50 by default, adjustable (o.projShare, o.form)
       - chances per game 25%: points his FG and PAT tries are worth at his own make rates, FGs at his usual distance
       - opponent 10%: kicker points his defense allows
     Weather and roof aren't a piece of their own: they change his projection, average and chances by a percent
     (dome +2%, retractable roof +1%, current-week forecast down to -30%) before he's compared.
       - range 10% x how much more a 52-yarder pays than a 35-yarder (none extra = 0, Sleeper's 5 vs 3 = full):
         50+ tries per game, net of what a 50+ miss costs
       - accuracy 5-15% by how much misses cost (Sleeper's default = 10%): points a game lost to missed FGs and PATs
     Whatever range and accuracy don't use goes to the projection. Small samples are pulled toward the league
     average. Only games before the week count. */
  const K_W = { proj: 0.45, att: 0.25, opp: 0.10, range: 0.10, acc: 0.10 };   // adds to 100%
  const K_RECENT = 3;                                     // "last 3 games" option for the average
  const K_PRIOR = { games: 3, fga: 10, fga50: 6, xpa: 40, fgmDist: 10 };
  const K_ROOF = { dome: 0.02, retractable: 0.01 };       // indoor kicking: a small boost (Sleeper already projects dome kickers higher)
  const K_DEFAULT = { fgm_0_19: 3, fgm_20_29: 3, fgm_30_39: 3, fgm_40_49: 4, fgm_50p: 5, xpm: 1, fgmiss: -1, xpmiss: -1 };
  const kickSettings = (sc) => (Object.keys(sc || {}).some((k) => /^(fg|xp)/.test(k)) ? sc : K_DEFAULT);
  const kBucket = (yd) => (yd < 20 ? "0_19" : yd < 30 ? "20_29" : yd < 40 ? "30_39" : yd < 50 ? "40_49" : null);
  function kickLine(st) {
    st = kickStatsFor(st || {});
    const has = (k) => k in st, n = (k) => num(st[k]);
    const m50 = n("fgm_50p"), x50 = n("fgmiss_50p");
    const ranges = ["0_19", "20_29", "30_39", "40_49"];
    const fgm = has("fgm") ? n("fgm") : ranges.reduce((a, r) => a + n("fgm_" + r), 0) + m50;
    const miss = has("fgmiss") ? n("fgmiss") : ranges.reduce((a, r) => a + n("fgmiss_" + r), 0) + x50;
    const fga = has("fga") ? n("fga") : fgm + miss;
    const xpm = n("xpm"), xpa = has("xpa") ? n("xpa") : xpm + n("xpmiss");
    return { fgm, fga, xpm, xpa, m50, a50: has("fga_50p") ? n("fga_50p") : m50 + x50, yds: n("fgm_yds") };
  }
  // points for a made field goal of `yd` yards in this league
  function fgValue(sc, yd) {
    sc = kickSettings(sc);
    const b = kBucket(yd);
    let v = num(sc.fgm) + num(sc.fgm_yds) * yd + num(sc.fgm_yds_over_30) * Math.max(0, yd - 30);
    if (b) v += num(sc["fgm_" + b]);
    else v += "fgm_50p" in sc ? num(sc.fgm_50p) : yd >= 60 && "fgm_60p" in sc ? num(sc.fgm_60p) : num(sc.fgm_50_59);
    return v;
  }
  // points a missed field goal of `yd` yards costs (a positive number)
  function fgMissCost(sc, yd) {
    sc = kickSettings(sc);
    const b = kBucket(yd);
    let v = num(sc.fgmiss);
    if (b) v += num(sc["fgmiss_" + b]);
    else v += "fgmiss_50p" in sc ? num(sc.fgmiss_50p) : yd >= 60 && "fgmiss_60p" in sc ? num(sc.fgmiss_60p) : num(sc.fgmiss_50_59);
    return Math.max(0, -v);
  }
  // how much more a 52-yarder pays than a 35-yarder: 0 (no extra) .. 1 (Sleeper's default 5 vs 3, or more)
  function longKickBonus(sc) {
    const lo = fgValue(sc, 35), hi = fgValue(sc, 52);
    return lo > 0 ? Math.max(0, Math.min(1, (hi / lo - 1) / (2 / 3))) : 0;
  }
  // the league's kicking settings, boiled down to what the score uses
  function kickerProfile(sc, opt = {}) {
    const k = kickSettings(sc), xpVal = "xpm" in k ? num(k.xpm) : 1, xpMiss = Math.max(0, -num(k.xpmiss));
    const bonus = longKickBonus(sc);
    // what a miss costs (points you don't get + any penalty) vs Sleeper's default (PAT 1+1, 35-yard FG 3+1)
    const missRatio = ((xpVal + xpMiss) / 2 + (fgValue(sc, 35) + fgMissCost(sc, 35)) / 4) / 2;
    const acc = Math.max(0.05, Math.min(0.15, K_W.acc * missRatio));
    const range = K_W.range * bonus;
    const P = K_W.proj + (K_W.range - range) + (K_W.acc - acc);          // the projection's share after range and accuracy
    // split between Sleeper's projection and his real stats (average points): opt.projShare, 50/50 by default
    const sh = Number.isFinite(opt.projShare) ? Math.max(0, Math.min(1, opt.projShare)) : 0.5;
    const W = { ...K_W, range, acc, proj: P * sh, avg: P * (1 - sh) };
    return { W, pool: P, projShare: sh, bonus, xpVal, xpMiss, missRatio, standard: k === K_DEFAULT, perYard: num(k.fgm_yds) || num(k.fgm_yds_over_30) ? true : false, sc: k };
  }
  // plain-English summary of a league's kicking settings
  function describeKicking(sc) {
    if (kickSettings(sc) === K_DEFAULT) return "Sleeper's standard kicker scoring (your league has no kicking settings)";
    const k = kickSettings(sc), parts = [], s = (v) => (v > 0 ? "+" : v < 0 ? "−" : "") + +Math.abs(v).toFixed(2);
    if (num(k.fgm_yds) || num(k.fgm_yds_over_30)) {
      const bits = [];
      if (num(k.fgm)) bits.push(`${+num(k.fgm).toFixed(2)} per field goal`);
      if (num(k.fgm_yds)) bits.push(`${+num(k.fgm_yds).toFixed(2)} per yard`);
      if (num(k.fgm_yds_over_30)) bits.push(`${+num(k.fgm_yds_over_30).toFixed(2)} per yard over 30`);
      const extra = [["40_49", "40–49"], ["50p", "50+"], ["50_59", "50–59"], ["60p", "60+"]].filter(([r]) => num(k["fgm_" + r])).map(([r, l]) => `${s(num(k["fgm_" + r]))} at ${l}`);
      parts.push("FG " + bits.concat(extra).join(" + "));
    } else {
      const v = [["under 40", fgValue(sc, 35)], ["40–49", fgValue(sc, 45)], ["50+", fgValue(sc, 52)]];
      parts.push(v[0][1] === v[1][1] && v[1][1] === v[2][1] ? `FG ${+v[0][1].toFixed(2)}` : "FG " + v.map(([l, x]) => `${+x.toFixed(2)} ${l}`).join(", "));
    }
    parts.push(`PAT ${s("xpm" in k ? num(k.xpm) : 1)}`);
    if (num(k.xpmiss)) parts.push(`missed PAT ${s(num(k.xpmiss))}`);
    const m = [25, 35, 45, 52].map((yd) => fgMissCost(sc, yd));
    if (m.every((x) => x === m[0])) { if (m[0]) parts.push(`missed FG −${+m[0].toFixed(2)}`); }
    else if (m[0] === m[1] && m[1] === m[2] && !m[3]) parts.push(`missed FG under 50 −${+m[0].toFixed(2)} (50+ misses free)`);
    else parts.push("missed FG " + [["under 40", m[1]], ["40–49", m[2]], ["50+", m[3]]].map(([l, x]) => `${x ? "−" + +x.toFixed(2) : "0"} ${l}`).join(", "));
    return parts.join(" · ");
  }
  function roofFor(game) {
    if (!game || awayFromHome(game)) return null;
    const st = STADIUMS[game.home];
    return st && st[3] !== "open" ? st[3] : null;
  }
  // kicker points each NFL defense allows per game (your scoring), pulled toward the average; rank 1 = allows the most
  function kickerDefense(b, rows, sched, upto) {
    const info = (pid) => b.db[pid] || b.rowInfo[pid] || {};
    const allowed = {}, games = {}, teams = new Set();
    for (const wk of Object.values(sched || {})) for (const t of Object.keys(wk)) teams.add(t);
    for (let w = 1; w <= upto; w++) {
      const wk = {};
      for (const r of (rows && rows[w]) || []) {
        const pid = rowPid(r);
        if ((mainPos(info(pid)) || mainPos(r.player || {}) || mainPos(r)) !== "K") continue;
        const st = r.stats || {};
        const v = num(projPoints(r, b.scoring, "K"));
        if (!("gp" in st ? num(st.gp) > 0 : v !== 0)) continue;
        const tm = String(r.team || info(pid).team || "").toUpperCase();
        const opp = String(oppOf(sched && sched[w] && sched[w][tm], tm) || r.opponent || "").toUpperCase();
        if (!opp || opp === tm) continue;
        wk[opp] = (wk[opp] || 0) + v;
      }
      for (const [d, v] of Object.entries(wk)) { allowed[d] = (allowed[d] || 0) + v; games[d] = (games[d] || 0) + 1; teams.add(d); }
    }
    const per = Object.keys(allowed).map((d) => allowed[d] / games[d]);
    const avg = per.length ? mean(per) : 0;
    const rating = {}, rank = {};
    for (const t of teams) rating[t] = ((allowed[t] || 0) + SOS_PRIOR * avg) / ((games[t] || 0) + SOS_PRIOR);
    [...teams].sort((x, y) => rating[y] - rating[x] || (x < y ? -1 : 1)).forEach((t, i) => { rank[t] = i + 1; });
    return { rating, rank, avg, n: teams.size };
  }
  /* o: { week, projRows, rows: {w: raw stats rows}, points: {w: weekPoints}, done, sched, wx(team) -> {pct, parts} or null } */
  function kickerRankings(b, o) {
    const info = (pid) => b.db[pid] || b.rowInfo[pid] || {};
    const sc = b.scoring || {};
    const owner = {};
    for (const t of b.teams) for (const pid of t.players) owner[pid] = t;
    const histTo = Math.min(o.week - 1, o.done);
    const result = o.week <= o.done ? "final" : o.week === o.done + 1 && o.points[o.week] ? "live" : null;
    const proj = {}, opp = {}, rowPl = {}, teamPlays = new Set();
    for (const r of o.projRows || []) {
      const pid = rowPid(r);
      if (!pid) continue;
      if ((mainPos(info(pid)) || mainPos(r.player) || mainPos(r)) !== "K") continue;
      const v = num(projPoints(r, sc, "K"));
      rowPl[pid] = r.player || {};
      if (r.opponent) opp[pid] = String(r.opponent);
      if (v > 0) { proj[pid] = v; const tm = r.team || (r.player && r.player.team) || info(pid).team; if (tm) teamPlays.add(String(tm).toUpperCase()); }
    }
    // each kicker's games before the week
    const hist = {};
    for (let w = 1; w <= histTo; w++) {
      for (const r of (o.rows && o.rows[w]) || []) {
        const pid = rowPid(r);
        if (!pid || (mainPos(info(pid)) || mainPos(r.player || {}) || mainPos(r)) !== "K") continue;
        const st = r.stats || {};
        const v = num(projPoints(r, sc, "K"));
        if (!("gp" in st ? num(st.gp) > 0 : v !== 0)) continue;
        const h = (hist[pid] = hist[pid] || { g: 0, fgm: 0, fga: 0, xpm: 0, xpa: 0, m50: 0, a50: 0, yds: 0, pts: [] });
        const k = kickLine(st);
        h.g++; h.pts.push(v);
        for (const f of ["fgm", "fga", "xpm", "xpa", "m50", "a50", "yds"]) h[f] += k[f];
      }
    }
    const prof = kickerProfile(sc, { projShare: o.projShare }), W = prof.W, bonus = prof.bonus, xpVal = prof.xpVal;
    const H = Object.values(hist), sum = (f) => H.reduce((a, h) => a + h[f], 0), G = sum("g");
    const lgPpg = G ? H.reduce((a, h) => a + h.pts.reduce((x, y) => x + y, 0), 0) / G : null;
    const lg = {
      fgaPg: G ? sum("fga") / G : 1.8, xpaPg: G ? sum("xpa") / G : 2.3,
      acc: sum("fga") >= 30 ? sum("fgm") / sum("fga") : 0.85, xpAcc: sum("xpa") >= 50 ? sum("xpm") / sum("xpa") : 0.95,
      dist: sum("fgm") >= 30 && sum("yds") ? sum("yds") / sum("fgm") : 37,
      a50: G ? sum("a50") / G : 0.3, acc50: sum("a50") >= 15 ? sum("m50") / sum("a50") : 0.68,
    };
    const dr = histTo >= 1 ? kickerDefense(b, o.rows, o.sched, histTo) : null;
    const v52 = fgValue(sc, 52), c52 = fgMissCost(sc, 52);
    const pids = new Set(Object.keys(proj));
    for (const pid of Object.keys(owner)) if (mainPos(info(pid)) === "K") pids.add(pid);
    const rows = [];
    for (const pid of pids) {
      const inf = Object.keys(info(pid)).length ? info(pid) : rowPl[pid] || {};
      if (mainPos(inf) !== "K") continue;
      const h = hist[pid] || { g: 0, fgm: 0, fga: 0, xpm: 0, xpa: 0, m50: 0, a50: 0, yds: 0, pts: [] };
      const nfl = String(inf.team || "").toUpperCase();
      const p = proj[pid] || 0, playing = p > 0;
      const g = (o.sched && o.sched[o.week] && o.sched[o.week][nfl]) || null;
      const oppT = String(oppOf(g, nfl) || opp[pid] || "").toUpperCase();
      const P = K_PRIOR.games;
      const fgaPg = (h.fga + P * lg.fgaPg) / (h.g + P), xpaPg = (h.xpa + P * lg.xpaPg) / (h.g + P);
      const dist = ((h.fgm && h.yds ? h.yds : 0) + K_PRIOR.fgmDist * lg.dist) / ((h.fgm && h.yds ? h.fgm : 0) + K_PRIOR.fgmDist);
      const acc = (h.fgm + K_PRIOR.fga * lg.acc) / (h.fga + K_PRIOR.fga);
      const xpAcc = (h.xpm + K_PRIOR.xpa * lg.xpAcc) / (h.xpa + K_PRIOR.xpa);
      const a50 = (h.a50 + P * lg.a50) / (h.g + P), acc50 = (h.m50 + K_PRIOR.fga50 * lg.acc50) / (h.a50 + K_PRIOR.fga50);
      const chances = fgaPg * acc * fgValue(sc, dist) + xpaPg * xpAcc * xpVal;          // points his tries are worth a game, at his own make rates
      const missCost = fgaPg * (1 - acc) * (fgValue(sc, dist) + fgMissCost(sc, dist)) + xpaPg * (1 - xpAcc) * (xpVal + prof.xpMiss);
      const range = a50 * (acc50 * v52 - (1 - acc50) * c52);                             // net points a game from 50+ tries
      const roof = roofFor(g ? { ...g, season: g.season || b.season, week: g.week || o.week } : null);
      const w = playing && typeof o.wx === "function" ? o.wx(nfl) : null;
      const wxPct = roof ? K_ROOF[roof] || 0 : w && w.pct ? -w.pct : 0;
      const wxMult = 1 + wxPct;                            // weather and roof change his points before he's compared
      // average points (your scoring): season, or his last 3 games (o.form "recent"), pulled toward the league average
      // by 3 games; no games yet league-wide: his projection
      const fp = o.form === "recent" ? h.pts.slice(-K_RECENT) : h.pts;
      const avgR = lgPpg === null ? p : (fp.reduce((x, y) => x + y, 0) + P * lgPpg) / (fp.length + P);
      const formAvg = fp.length ? mean(fp) : null, formN = fp.length;
      const t = owner[pid];
      const act = result && o.points[o.week] ? o.points[o.week][pid] : null;
      rows.push({ pid, pos: "K", name: inf.full_name || [inf.first_name, inf.last_name].filter(Boolean).join(" ") || pid, nfl: inf.team || "",
        opp: oppT, oppTeam: oppT, oppRank: dr && oppT ? dr.rank[oppT] || null : null, oppAllowed: dr && oppT ? dr.rating[oppT] : null,
        injury: inf.injury_status || "", proj: p, playing, games: h.g, form: h.g ? mean(h.pts) : null,
        fgm: h.fgm, fga: h.fga, m50: h.m50, a50: h.a50, fgaPg: h.g ? h.fga / h.g : null, xpaPg: h.g ? h.xpa / h.g : null,
        fgPct: h.fga ? h.fgm / h.fga : null, xpm: h.xpm, xpa: h.xpa, xpPct: h.xpa ? h.xpm / h.xpa : null, dist: h.fgm && h.yds ? h.yds / h.fgm : null,
        fgaPgR: fgaPg, xpaPgR: xpaPg, accR: acc, xpAccR: xpAcc, distR: dist, a50R: a50, acc50R: acc50,
        chances, chancesAdj: chances * wxMult, projAdj: p * wxMult, formAvg, formN, avgR, avgAdj: avgR * wxMult, acc: -missCost, missCost, range, roof, wx: w && w.pct ? w : null, wxPct,
        status: playing ? "on" : nfl && teamPlays.size > 20 && !teamPlays.has(nfl) ? "bye" : "out",
        ownerRid: t ? t.rid : null, ownerName: t ? t.name : "", actual: act ? act.pts : result === "final" ? 0 : null,
        played: result === "final" || !!(result === "live" && act && act.played) });
    }
    // compare each piece with every kicker playing this week
    const pool = rows.filter((r) => r.playing);
    const zOf = (f) => {
      const v = pool.map((r) => r[f]).filter((x) => x !== null && Number.isFinite(x));
      const m = mean(v), sd = pstdev(v);
      return (r) => (sd > 1e-9 && Number.isFinite(r[f]) ? (r[f] - m) / sd : 0);
    };
    const z = { proj: zOf("projAdj"), avg: zOf("avgAdj"), att: zOf("chancesAdj"), opp: zOf("oppAllowed"), range: zOf("range"), acc: zOf("acc") };
    for (const r of rows) {
      r.z = { proj: z.proj(r), avg: z.avg(r), att: z.att(r), opp: r.oppAllowed === null ? 0 : z.opp(r), range: z.range(r), acc: z.acc(r) };
      r.composite = Object.keys(W).reduce((a, k) => a + W[k] * r.z[k], 0);
    }
    const sdC = pstdev(pool.map((r) => r.composite)) || 1, mC = mean(pool.map((r) => r.composite));
    for (const r of rows) r.score = r.playing ? Math.max(0, Math.min(100, 50 + 15 * (r.composite - mC) / sdC)) : 0;
    rows.sort((a, c) => c.score - a.score || c.proj - a.proj);
    let n = 0;
    for (const r of rows) if (r.playing) r.posRank = ++n;
    if (result === "final") rows.filter((r) => r.actual !== null).slice().sort((a, c) => c.actual - a.actual).forEach((r, i) => { r.actualRank = i + 1; });
    return { rows, result, histTo, weights: W, pool: prof.pool, projShare: prof.projShare, form: o.form === "recent" ? "recent" : "season", bonus, sdC, mC, lgPpg, oppAvg: dr ? dr.avg : null, profile: prof, settings: describeKicking(sc), league: lg, n: pool.length };
  }

  /* Kickers for the fantasy playoffs: the weekly kicker score for each playoff week left (every game played so far
     counts, Sleeper's projection for that week, his opponent and roof; no forecast that far ahead). Playoff score =
     the average over those weeks, with a bye or a week he's projected out counting 0, so a kicker who misses a
     playoff week sinks. */
  function kickerPlayoffRankings(b, o) {
    const weeks = [];
    for (let w = Math.max(o.done + 1, b.regEnd + 1); w <= b.lastWeek; w++) weeks.push(w);
    const by = {};
    const per = weeks.map((w) => (b.proj[w] ? kickerRankings(b, { week: w, projRows: b.proj[w], rows: o.rows, points: o.points, done: o.done, sched: o.sched }) : null));
    per.forEach((kr, i) => {
      if (!kr) return;
      for (const r of kr.rows) {
        const x = (by[r.pid] = by[r.pid] || { ...r, wk: {} });
        x.wk[weeks[i]] = { score: r.playing ? r.score : 0, playing: r.playing, status: r.status, opp: r.oppTeam, oppRank: r.oppRank, roof: r.roof, proj: r.proj,
          home: !!(o.sched && o.sched[weeks[i]] && o.sched[weeks[i]][String(r.nfl || "").toUpperCase()] && o.sched[weeks[i]][String(r.nfl || "").toUpperCase()].home === String(r.nfl || "").toUpperCase()) };
      }
    });
    const have = weeks.filter((w, i) => per[i]);
    const rows = Object.values(by).map((x) => {
      const sc = have.map((w) => (x.wk[w] ? x.wk[w].score : 0));
      const played = have.filter((w) => x.wk[w] && x.wk[w].playing).length;
      return { ...x, score: have.length ? sc.reduce((a, v) => a + v, 0) / have.length : 0, playoffWeeks: played, playing: played > 0 };
    });
    rows.sort((a, c) => c.score - a.score || c.proj - a.proj);
    let n = 0;
    for (const r of rows) if (r.playing) r.posRank = ++n;
    return { rows, weeks: have, missing: weeks.filter((w, i) => !per[i]) };
  }
  /* ---------------- defense vs position and strength of schedule ----------------
     Each NFL defense is rated by the fantasy points (your league's scoring) it has allowed per game to
     each position group: all QBs, RBs, WRs or TEs who played against it, added up for the game. Early
     in the season a defense is pulled toward the league average (SOS_PRIOR games of it), so one wild
     game can't make it look terrible. Rank 1 = gives up the most points = easiest matchup. */
  const SOS_POS = ["QB", "RB", "WR", "TE"];
  const SOS_PRIOR = 3;
  const oppOf = (g, team) => (!g ? null : g.home === team ? g.away : g.away === team ? g.home : null);
  // rows: { week: raw stats rows }, sched: loadSchedule(), upto: last finished week to use
  function defenseRatings(b, rows, sched, upto) {
    const info = (pid) => b.db[pid] || b.rowInfo[pid] || {};
    const allowed = {}, games = {}, teams = new Set();
    for (const wk of Object.values(sched || {})) for (const t of Object.keys(wk)) teams.add(t);
    for (let w = 1; w <= upto; w++) {
      const rs = rows && rows[w];
      if (!rs || !rs.length) continue;
      const wk = {};                            // defense -> pos -> points this week
      for (const r of rs) {
        const pid = rowPid(r);
        const pos = mainPos(info(pid)) || mainPos(r.player || {}) || mainPos(r);
        if (!SOS_POS.includes(pos)) continue;
        const st = r.stats || {};
        const v = num(projPoints(r, b.scoring, pos));
        if (!("gp" in st ? num(st.gp) > 0 : v !== 0)) continue;
        const tm = String(r.team || info(pid).team || "").toUpperCase();
        const opp = String(oppOf(sched && sched[w] && sched[w][tm], tm) || r.opponent || "").toUpperCase();
        if (!opp || opp === tm) continue;
        teams.add(opp);
        (wk[opp] = wk[opp] || { QB: 0, RB: 0, WR: 0, TE: 0 })[pos] += v;
      }
      for (const [d, p] of Object.entries(wk)) {
        games[d] = (games[d] || 0) + 1;
        const a = (allowed[d] = allowed[d] || { QB: 0, RB: 0, WR: 0, TE: 0 });
        for (const pos of SOS_POS) a[pos] += p[pos];
      }
    }
    const avg = {};
    for (const pos of SOS_POS) {
      const per = Object.keys(allowed).map((d) => allowed[d][pos] / games[d]);
      avg[pos] = per.length ? mean(per) : 0;
    }
    const ratings = {}, ranks = {};
    for (const t of teams) {
      const g = games[t] || 0, a = allowed[t] || { QB: 0, RB: 0, WR: 0, TE: 0 };
      ratings[t] = {};
      for (const pos of SOS_POS) ratings[t][pos] = (a[pos] + SOS_PRIOR * avg[pos]) / (g + SOS_PRIOR);
    }
    for (const pos of SOS_POS) {
      ranks[pos] = {};
      [...teams].sort((x, y) => ratings[y][pos] - ratings[x][pos] || (x < y ? -1 : 1)).forEach((t, i) => { ranks[pos][t] = i + 1; });
    }
    return { ratings, ranks, games, avg, teams: [...teams].sort(), upto, n: teams.size };
  }
  // average opponent rating over `weeks` for every team, ranked 1 (easiest) .. N; byes are skipped
  function scheduleStrength(dr, sched, weeks) {
    const out = {};
    for (const pos of SOS_POS) {
      const avgs = [];
      for (const t of dr.teams) {
        const opps = weeks.map((w) => oppOf(sched && sched[w] && sched[w][t], t)).filter(Boolean);
        if (!opps.length) continue;
        avgs.push([t, mean(opps.map((o) => (dr.ratings[o] ? dr.ratings[o][pos] : dr.avg[pos]))), opps]);
      }
      avgs.sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1));
      out[pos] = {};
      avgs.forEach(([t, a, opps], i) => { out[pos][t] = { rank: i + 1, avg: a, games: opps.length, opps }; });
    }
    return out;
  }
  // both strength-of-schedule ranges the pages show: rest of the regular season and the fantasy playoffs
  function sosRanges(b, dr, sched, from) {
    const reg = [], po = [];
    for (let w = from; w <= b.regEnd; w++) reg.push(w);
    for (let w = Math.max(from, b.regEnd + 1); w <= b.lastWeek; w++) po.push(w);
    return { reg: scheduleStrength(dr, sched, reg), po: scheduleStrength(dr, sched, po), regWeeks: reg, poWeeks: po };
  }
  // stats rows for every finished week + the NFL schedule (what defenseRatings needs)
  async function loadDefenseData(net, b, upto) {
    const weeks = [];
    for (let w = 1; w <= upto; w++) weeks.push(w);
    const [rs, sched] = await Promise.all([Promise.all(weeks.map((w) => loadWeekRows(net, b.season, w, "stats"))), loadSchedule(net, b.season).catch(() => ({}))]);
    const rows = {};
    weeks.forEach((w, i) => { rows[w] = rs[i]; });
    return { rows, sched: sched || {} };
  }
  // rank 1 = bright green ... rank n = dark red (with the number always shown, so color is never the only cue)
  function sosColor(rank, n = 32) {
    const t = n > 1 ? Math.min(1, Math.max(0, (rank - 1) / (n - 1))) : 0.5;
    // bright green -> amber -> dark red
    const hue = t < 0.5 ? 135 - 95 * (t / 0.5) : 40 - 40 * ((t - 0.5) / 0.5);
    const light = t < 0.5 ? 38 + 4 * (t / 0.5) : 42 - 14 * ((t - 0.5) / 0.5), sat = t < 0.5 ? 70 + 15 * (t / 0.5) : 85 - 15 * ((t - 0.5) / 0.5);
    return { bg: `hsl(${hue.toFixed(0)} ${sat.toFixed(0)}% ${light.toFixed(0)}%)`, fg: "#fff" };
  }
  /* Rest-of-season rankings, built like the trade values: a weekly rate (50% points per game in games he
     played + 50% Sleeper's projected points per game in weeks he's projected to play; fewer than
     FULL_GAMES games lean on the projection) times the weeks left through the last fantasy week.
     Missed games so far never lower his points per game. Weeks left that he won't play are discounted:
     a bye counts BYE_CREDIT of a week; weeks projected out count ROS_OUT_CREDITS in order (the first
     barely hurts, each more one costs more, a player out for the rest of the season sinks).
     o: { points: {w: weekPoints}, done, proj: {w: rows} } */
  const ROS_OUT_CREDITS = [0.8, 0.5, 0.25, 0.1];
  function restOfSeasonRankings(b, o) {
    const info = (pid) => b.db[pid] || b.rowInfo[pid] || {};
    const owner = {};
    for (const t of b.teams) for (const pid of t.players) owner[pid] = t;
    const so = {}, gms = {}, rowPl = {}, livePlayed = {};
    for (let w = 1; w <= o.done; w++) for (const [pid, g] of Object.entries(o.points[w] || {})) {
      if (!g.played) continue;
      so[pid] = (so[pid] || 0) + g.pts; gms[pid] = (gms[pid] || 0) + 1;
    }
    const weeks = [];
    for (let w = o.done + 1; w <= b.lastWeek; w++) weeks.push(w);
    const projW = {}, teamPlays = {};
    for (const w of weeks) {
      projW[w] = {}; teamPlays[w] = new Set();
      const live = o.points[w] || {};
      for (const [pid, g] of Object.entries(live)) if (g.played) {          // his game this week is over
        so[pid] = (so[pid] || 0) + g.pts; gms[pid] = (gms[pid] || 0) + 1; livePlayed[pid] = w;
      }
      for (const r of o.proj[w] || []) {
        const pid = rowPid(r);
        if (!pid) continue;
        if (r.player) rowPl[pid] = r.player;
        const inf = info(pid);
        const pos = mainPos(inf) || mainPos(r.player || {}) || mainPos(r);
        const v = num(projPoints(r, b.scoring, pos));
        if (v <= 0) continue;
        const tm = String(r.team || (r.player && r.player.team) || inf.team || "").toUpperCase();
        if (tm) teamPlays[w].add(tm);
        if (SOS_POS.includes(pos)) projW[w][pid] = v;
      }
    }
    const haveProj = weeks.some((w) => Object.keys(projW[w]).length);
    const pids = new Set([...Object.keys(so), ...Object.keys(owner)]);
    for (const w of weeks) for (const pid of Object.keys(projW[w])) pids.add(pid);
    const rows = [];
    for (const pid of pids) {
      const inf = Object.keys(info(pid)).length ? info(pid) : rowPl[pid] || {};
      const pos = mainPos(inf);
      if (!SOS_POS.includes(pos)) continue;
      const nfl = String(inf.team || "").toUpperCase();
      const g = gms[pid] || 0, scored = so[pid] || 0, ppg = g ? scored / g : 0;
      let credit = 0, outs = 0, projSum = 0, projN = 0;
      const byeWeeks = [], outWeeks = [];
      for (const w of weeks) {
        if (livePlayed[pid] === w) { credit += 1; continue; }
        const v = projW[w][pid] || 0;
        if (!haveProj || v > 0) { credit += 1; if (v > 0) { projSum += v; projN++; } continue; }
        if (nfl && teamPlays[w].size > 20 && !teamPlays[w].has(nfl)) { credit += BYE_CREDIT; byeWeeks.push(w); continue; }
        credit += ROS_OUT_CREDITS[outs] || 0; outs++; outWeeks.push(w);
      }
      const projPg = projN ? projSum / projN : 0;
      const BL = blendFor(b);
      const wDone = !projN ? 1 : g ? BL.done * Math.min(1, g / BL.full) : 0;
      const rate = wDone * ppg + (1 - wDone) * projPg;
      const t = owner[pid];
      if (!scored && !rate && !t) continue;
      rows.push({ pid, pos, name: inf.full_name || [inf.first_name, inf.last_name].filter(Boolean).join(" ") || pid, nfl,
        injury: inf.injury_status || "", scored, games: g, ppg: g ? ppg : null, projPg: projN ? projPg : null, rate,
        weeksLeft: weeks.length, credit, byeWeeks, outWeeks, ros: rate * credit, total: scored + projSum,
        ownerRid: t ? t.rid : null, ownerName: t ? t.name : "" });
    }
    rows.sort((a, c) => c.ros - a.ros || c.rate - a.rate || c.scored - a.scored);
    const cnt = {};
    let flex = 0;
    for (const r of rows) { r.posRank = cnt[r.pos] = (cnt[r.pos] || 0) + 1; if (r.pos !== "QB") r.flexRank = ++flex; }
    return { rows, weeks };
  }

  /* ---------------- start or sit: who scores the most this week ----------------
     Each player's week is modeled as normal(score, sd), floored at 0, where score is his weekly-ranking
     score (projection / average blend) and sd is how much his own scoring has swung this season, pulled
     toward a typical swing for his position when he has few games. Win chance = share of simulated weeks
     in which he outscores the others (fixed seed, so the same picks always give the same answer). */
  const SS_SIMS = 20000, SS_PRIOR_GAMES = 4;
  function startSitOdds(players, seed = 20261129) {
    const z90 = 1.2816;
    const info = players.map((p) => {
      const mu = Math.max(0, num(p.score));
      if (mu <= 0) return { mu: 0, sd: 0 };
      const h = (p.hist || []).map(num);
      const typical = Math.max(3, (p.pos === "QB" ? 0.35 : 0.5) * mu);
      let sd = typical;
      if (h.length >= 2) {
        const m = mean(h), v = h.reduce((a, x) => a + (x - m) ** 2, 0) / (h.length - 1);
        const n = h.length - 1;
        sd = Math.sqrt((n * v + SS_PRIOR_GAMES * typical * typical) / (n + SS_PRIOR_GAMES));
      }
      return { mu, sd };
    });
    const wins = players.map(() => 0);
    let a = seed >>> 0;
    const rnd = () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const gauss = () => { let u = 0, v = 0; while (!u) u = rnd(); while (!v) v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
    if (players.length) {
      const draw = new Array(players.length);
      for (let s = 0; s < SS_SIMS; s++) {
        let best = -1, top = [];
        for (let i = 0; i < players.length; i++) {
          const x = info[i].mu > 0 ? Math.max(0, info[i].mu + info[i].sd * gauss()) : 0;
          draw[i] = x;
          if (x > best + 1e-9) { best = x; top = [i]; } else if (Math.abs(x - best) <= 1e-9) top.push(i);
        }
        for (const i of top) wins[i] += 1 / top.length;
      }
    }
    return players.map((p, i) => ({ chance: players.length ? wins[i] / SS_SIMS : 0, mean: info[i].mu, sd: info[i].sd,
      low: Math.max(0, info[i].mu - z90 * info[i].sd), high: info[i].mu + z90 * info[i].sd }));
  }

  /* ---------------- opponent picker: who do I have the best chance to beat? ----------------
     Each team plays the best lineup it would set before kickoff (by expected points), then that lineup is
     simulated. A player's expected points: QB/RB/WR/TE use the weekly rankings score (Sleeper's projection for
     the week blended with his season points per game played, the Player Rankings default); kickers and defenses
     the same blend from their own numbers. Weather (o.wx) lowers expected points; in the next week, Questionable
     players play 78% of the time and Doubtful 10% (Out: 0), and the lineup is reset to whoever plays; a spot nobody
     on the roster can fill gets the best healthy free agent for it (same blend). A week is
     normal(expected, sd) per player, floored at 0, with sd from his own swings pulled toward a typical swing
     (the Start or Sit model). Same random draws for your team against every opponent, fixed seed. */
  const OP_SIMS = 10000, OP_PLAY = { Questionable: 0.78, Doubtful: 0.10, Out: 0, IR: 0, PUP: 0, Sus: 0, NA: 0 };
  /* One week's model: every team's best lineup and a sampler for its simulated scores (shared by the Opponent Picker
     and the Playoff Simulator). o: week, projRows, points, done, projWeight, form, injuries, out, wx, sched, seed. */
  function weekModel(b, o) {
    const info = (pid) => b.db[pid] || b.rowInfo[pid] || {};
    const pw = Number.isFinite(o.projWeight) ? o.projWeight : WEEKLY_PROJ;
    const form = o.form === "recent" ? "recent" : "season";
    const wr = weeklyRankings(b, { week: o.week, projRows: o.projRows, points: o.points, done: o.done, form, projWeight: pw });
    const byPid = {};
    for (const r of wr.rows) byPid[r.pid] = r;
    const projKD = {};
    for (const r of o.projRows || []) {
      const pid = rowPid(r); if (!pid) continue;
      const pos = mainPos(info(pid)) || mainPos(r.player) || mainPos(r);
      if (pos === "K" || pos === "DEF") projKD[pid] = num(projPoints(r, b.scoring, pos));
    }
    const histOf = (pid) => { const h = []; for (let w = 1; w <= o.done; w++) { const x = o.points[w] && o.points[w][pid]; if (x && x.played) h.push(num(x.pts)); } return h; };
    const nextWeek = o.week === b.cw;
    const injuries = o.injuries !== false;
    const player = (pid) => {
      const inf = info(pid), pos = mainPos(inf);
      if (!pos || !Object.values(SLOT_ACCEPTS).some((a) => a.includes(pos))) return null;
      const hist = histOf(pid), ppg = hist.length ? mean(hist) : null;
      let mu, proj;
      if (byPid[pid]) { const r = byPid[pid]; proj = r.proj || 0; mu = r.playing ? r.score : 0;
        // injuries off: a player with a game but no projection (Sleeper zeroes injured players) plays at his average
        // a player with a game but no projection (Sleeper zeroes injured players) plays at his average when injuries are
        // off, or when his "Out" tag is probably last week's
        const carry0 = injuries && nextWeek && inf.injury_status === "Out" && outCarries(inf.team, o.week, o.sched);
        if ((!injuries || carry0) && !r.playing && r.status === "out") { const avg = form === "recent" && hist.length ? mean(hist.slice(-K_RECENT)) : ppg; mu = avg || 0; } }
      else { const avg = form === "recent" && hist.length ? mean(hist.slice(-K_RECENT)) : ppg; proj = projKD[pid] || 0; mu = proj > 0 ? (avg === null ? proj : pw * proj + (1 - pw) * avg) : 0; }
      const wx = typeof o.wx === "function" && mu > 0 ? o.wx(pid, pos, inf.team) : null;
      if (wx && wx.pct) mu *= 1 - wx.pct;                          // negative pct: a boost (defenses in bad weather)
      const inj = inf.injury_status || "";
      const userOut = !!(o.out && o.out.has(String(pid)));             // not included by the user: never plays, next best starts
      // included players play as often as Sleeper's injury tag says (Questionable 78%, Doubtful 10%, Out 0%), every
      // simulated week on its own; with injuries off, every included player plays
      const outCarry = injuries && nextWeek && inj === "Out" && outCarries(inf.team, o.week, o.sched);
      const play = userOut || mu <= 0 ? 0 : outCarry ? OUT_CARRY : injuries && nextWeek && inj in OP_PLAY ? OP_PLAY[inj] : 1;
      const typical = Math.max(3, (pos === "QB" ? 0.35 : 0.5) * mu);
      let sd = typical;
      if (hist.length >= 2) { const m = mean(hist), v = hist.reduce((a, x) => a + (x - m) ** 2, 0) / (hist.length - 1), n = hist.length - 1; sd = Math.sqrt((n * v + SS_PRIOR_GAMES * typical * typical) / (n + SS_PRIOR_GAMES)); }
      return { pid: String(pid), pos, name: inf.full_name || [inf.first_name, inf.last_name].filter(Boolean).join(" ") || pid, nfl: inf.team || "", injury: inj, proj, mu, sd, play, ppg, wx: wx && wx.pct ? wx : null, userOut, outCarry };
    };
    // free agents: healthy players on no roster with a game that week, best first (they fill spots a roster can't)
    const owned = new Set(b.teams.flatMap((t) => t.players.map(String)));
    const faIds = new Set();
    for (const r of wr.rows) if (!owned.has(r.pid)) faIds.add(r.pid);
    for (const pid of Object.keys(projKD)) if (!owned.has(pid)) faIds.add(pid);
    const FA = [...faIds].map(player).filter((p) => p && p.mu > 0 && p.play >= 1 && (!injuries || !p.injury)).map((p) => ({ ...p, fa: true })).sort((x, y) => y.mu - x.mu);
    // best lineup from the roster (tightest slots first, like bestLineup); a spot nobody on the roster can fill
    // gets the best free agent who fits it
    const fillLineup = (pool) => {
      const order = b.slots.slice().sort((x, y) => SLOT_ACCEPTS[x].length - SLOT_ACCEPTS[y].length);
      const left = pool.filter((p) => p.mu > 0).sort((x, y) => y.mu - x.mu), used = [], taken = new Set();
      const empty = [];
      for (const slot of order) {
        const acc = SLOT_ACCEPTS[slot], i = left.findIndex((p) => acc.includes(p.pos));
        if (i >= 0) { used.push(left[i]); left.splice(i, 1); } else empty.push(slot);
      }
      for (const slot of empty) {
        const fa = FA.find((p) => SLOT_ACCEPTS[slot].includes(p.pos) && !taken.has(p.pid));
        if (fa) { used.push(fa); taken.add(fa.pid); }
      }
      return used;
    };
    const teamOf = (rid) => {
      const t = b.teams.find((x) => x.rid === rid);
      const pl = t.players.map(player).filter(Boolean);
      const lineupFor = (avail) => fillLineup(pl.filter((p) => p.fa || avail(p)));
      const exp = lineupFor((p) => p.play > 0);                       // the lineup he'd set if everyone who might play does
      // who starts in a starter's place in the simulated weeks he sits
      for (const p of exp) if (p.play > 0 && p.play < 1) {
        const inExp = new Set(exp.map((q) => q.pid)), alt = lineupFor((q) => q.play > 0 && q.pid !== p.pid);
        const sub = alt.find((q) => !inExp.has(q.pid));
        p.sub = sub ? sub.name : null;
      }
      return { rid, name: t.name, owner: t.owner, avatar: t.avatar || "", players: pl, lineup: exp, lineupFor, markedOut: pl.filter((p) => p.userOut),
        expected: exp.reduce((a, p) => a + p.mu * p.play, 0),
        seasonAvg: exp.reduce((a, p) => a + (p.ppg === null ? p.mu : p.ppg), 0),
        uncertain: pl.filter((p) => p.play > 0 && p.play < 1) };
    };
    // simulate one team's week: who plays, the lineup he'd set, then each starter's points
    let seed = (o.seed || 20261214) >>> 0;
    const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const gauss = () => { let u = 0, v = 0; while (!u) u = rnd(); while (!v) v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
    const simTeam = (T, out) => {
      const cache = new Map();
      for (let s = 0; s < out.length; s++) {
        let key = "";
        for (const p of T.uncertain) key += rnd() < p.play ? "1" : "0";
        let lu = cache.get(key);
        if (!lu) { const on = new Set(T.uncertain.filter((p, i) => key[i] === "1").map((p) => p.pid)); lu = T.lineupFor((p) => p.play >= 1 || on.has(p.pid)); cache.set(key, lu); }
        let x = 0;
        for (const p of lu) x += Math.max(0, p.mu + p.sd * gauss());
        out[s] = x;
      }
      return out;
    };
    return { teamOf, simTeam, nextWeek, pw, form, injuries };
  }
  function opponentPicker(b, o) {
    const { teamOf, simTeam, nextWeek, pw, form, injuries } = weekModel(b, o);
    const pctl = (arr, q) => { const a = Float64Array.from(arr).sort(); return a[Math.min(a.length - 1, Math.max(0, Math.round(q * (a.length - 1))))]; };
    // the full spread of a set of simulated weeks: mean, standard deviation, extremes, percentiles and the most likely
    // score (the peak of a 1-point histogram, smoothed over ±2 points so sampling noise doesn't pick it)
    const describe = (arr) => {
      const a = Float64Array.from(arr).sort(), n = a.length, q = (p) => a[Math.min(n - 1, Math.max(0, Math.round(p * (n - 1))))];
      let m = 0; for (const x of a) m += x; m /= n;
      let v = 0; for (const x of a) v += (x - m) ** 2;
      const lo = Math.floor(a[0]), bins = new Float64Array(Math.floor(a[n - 1]) - lo + 1);
      for (const x of a) bins[Math.floor(x) - lo]++;
      let best = 0, bi = 0;
      for (let i = 0; i < bins.length; i++) { let t = 0; for (let k = -2; k <= 2; k++) t += bins[i + k] || 0; if (t > best) { best = t; bi = i; } }
      return { mean: m, sd: Math.sqrt(v / (n - 1)), min: a[0], max: a[n - 1], p01: q(0.01), p10: q(0.1), p25: q(0.25), median: q(0.5), p75: q(0.75), p90: q(0.9), p99: q(0.99), mode: lo + bi + 0.5 };
    };
    const sims = o.sims || OP_SIMS;
    const me = teamOf(o.me), mine = simTeam(me, new Float64Array(sims));
    let meSum = 0; for (const x of mine) meSum += x; me.expected = meSum / sims;
    const meStats = describe(mine), meLine = +o.line || 140, meLow = +o.low || 120; let meOver = 0, meUnder = 0; for (const x of mine) { if (x > meLine) meOver++; if (x < meLow) meUnder++; }
    const meSummary = { mean: meStats.mean, p10: meStats.p10, p90: meStats.p90, stats: meStats, over: meOver / sims, under: meUnder / sims };
    const rows = (o.opps || []).filter((rid) => rid !== o.me).map((rid) => {
      const T = teamOf(rid), theirs = simTeam(T, new Float64Array(sims));
      let w = 0, close = 0, up10 = 0, down10 = 0;
      const diff = new Float64Array(sims);
      for (let s = 0; s < sims; s++) { const d = mine[s] - theirs[s]; diff[s] = d; w += d > 0 ? 1 : d === 0 ? 0.5 : 0;
        if (Math.abs(d) <= 5) close++; if (d >= 10) up10++; if (d <= -10) down10++; }
      const line = +o.line || 140, low = +o.low || 120; let over = 0, under = 0;
      for (let s = 0; s < sims; s++) { if (theirs[s] > line) over++; if (theirs[s] < low) under++; }
      const st = describe(theirs), ms = describe(diff), win = w / sims;
      T.expected = st.mean;                                            // the simulated average: fill-ins count when someone sits
      return { ...T, win, winMoe: 1.96 * Math.sqrt(win * (1 - win) / sims), margin: ms.mean, mean: st.mean, p10: st.p10, p90: st.p90, stats: st, marginStats: ms,
        close: close / sims, up10: up10 / sims, down10: down10 / sims, over: over / sims, line, under: under / sims, low };
    });
    rows.sort((x, y) => y.win - x.win);
    return { me: { ...me, ...meSummary }, rows, week: o.week, nextWeek, projWeight: pw, form, sims, injuries };
  }

  /* ---------------- Playoff Simulator ----------------
     Plays out the rest of the season sims times. Each team's weekly score comes from weekModel (best lineup, injury
     odds and weather for the coming week only, players you left out, the projection/average blend). Before the
     bracket exists, the rest of the regular season is played on the real schedule and teams are seeded with the
     Odds Simulator's rule (each seed by record or by points; byes for the seeds marked). In the playoffs, finished
     rounds are locked in. Each unplayed round, the highest seed left picks the opponent it is likeliest to beat (its
     win chance over all simulated weeks), then the next highest, and so on; the coming round can instead use the
     matchups already set in Sleeper. A locked game ("w:a-b" -> winner) always goes to that winner. */
  function playoffSim(b, o) {
    const N = o.sims || 5000, rids = b.teams.map((t) => t.rid), R = o.roundWeeks.length;
    const base = { points: o.points, done: o.done, projWeight: o.projWeight, form: o.form, injuries: o.injuries, out: o.out, sched: o.sched };
    const models = {}, modelFor = (w, k) => {
      if (!models[w]) { const src = o.proj[w] ? w : o.projFallback; models[w] = weekModel(b, { ...base, week: src, projRows: o.proj[src] || [], wx: src === b.cw ? o.wx : null, seed: 20261224 + 7919 * w + (k || 0) }); }
      return models[w];
    };
    const teams = {};
    const sample = (w, k = 0) => {                                  // every team's simulated scores that week
      const key = `${w}:${k}`, M = modelFor(w, k), out = {};
      for (const rid of rids) { if (!teams[key + ":" + rid]) teams[key + ":" + rid] = M.teamOf(rid); out[rid] = M.simTeam(teams[key + ":" + rid], new Float64Array(N)); }
      return out;
    };
    // regular season still to play (before the bracket exists)
    const regS = (o.regLeft || []).map((w, k) => ({ w, pairs: (o.regSched || {})[w] || [], S: sample(o.regModelWeek || w, k + 1) }));
    // playoff weeks
    const PS = {}; for (const w of o.roundWeeks) PS[w] = sample(w);
    const winP = {};
    const pWin = (w, a, c) => {                                      // a's chance to beat c in week w, over every simulated week
      const k = `${w}:${a}:${c}`; if (k in winP) return winP[k];
      const A = PS[w][a], C = PS[w][c]; let x = 0; for (let i = 0; i < N; i++) x += A[i] > C[i] ? 1 : A[i] === C[i] ? 0.5 : 0;
      winP[k] = x / N; winP[`${w}:${c}:${a}`] = 1 - x / N; return winP[k];
    };
    const lockOf = (w, a, c) => { const L = o.locks || {}; return L[`${w}:${Math.min(a, c)}-${Math.max(a, c)}`]; };
    const pickCache = {};
    const pairUp = (w, list, seedOf, r) => {                         // top seed left picks, then the next
      if (r === o.fixedRound && o.fixed && o.fixed.length) {
        const inL = new Set(list), pairs = o.fixed.filter(([a, c]) => inL.has(a) && inL.has(c));
        if (pairs.length * 2 === list.length) return pairs;
      }
      const left = list.slice().sort((a, c) => seedOf[a] - seedOf[c]), pairs = [];
      const key = w + ":" + left.join(",");                           // same teams in the same seed order pick the same way
      if (pickCache[key]) return pickCache[key];
      while (left.length >= 2) {
        const top = left.shift();
        let bi = 0, bp = -1; left.forEach((x, i) => { const pw = pWin(w, top, x); if (pw > bp + 1e-9) { bp = pw; bi = i; } });
        pairs.push([top, left.splice(bi, 1)[0]]);
      }
      return (pickCache[key] = pairs);
    };
    const nPO = o.nPlayoff, byeSeeds = new Set(o.byeSeeds || []), rule = (o.seedRule || "").padEnd(nPO, "R").slice(0, nPO);
    const seedTeams = (st) => {                                      // seeds 1..n: each by record or by points
      const left = rids.slice(), out = [];
      const recKey = (r) => { const x = st[r], g = x.w + x.l + x.t || 1; return (x.w + 0.5 * x.t) / g; };
      for (let i = 0; i < nPO && left.length; i++) {
        left.sort((a, c) => rule[i] === "P" ? st[c].pf - st[a].pf : recKey(c) - recKey(a) || st[c].pf - st[a].pf);
        out.push(left.shift());
      }
      return out;
    };
    const tally = {}; for (const r of rids) tally[r] = { make: 0, bye: 0, reach: new Array(R + 1).fill(0), title: 0, seedSum: 0 };
    const live = !!o.bracket;
    for (let s = 0; s < N; s++) {
      let seeds, alive, startR;
      if (live) { seeds = o.bracket.seeds; alive = new Set(o.bracket.alive); startR = o.bracket.fromRound; }
      else {
        const st = {}; for (const r of rids) st[r] = { ...o.standings[r] };
        for (const g of regS) {
          const sc = {}; for (const r of rids) sc[r] = g.S[r][s];
          for (const [a, c] of g.pairs) { st[a].pf += sc[a]; st[c].pf += sc[c]; if (sc[a] > sc[c]) { st[a].w++; st[c].l++; } else if (sc[c] > sc[a]) { st[c].w++; st[a].l++; } else { st[a].t++; st[c].t++; } }
          if (o.median) { const v = Object.values(sc).sort((x, y) => x - y), mid = v.length / 2, med = v.length % 2 ? v[Math.floor(mid)] : (v[mid - 1] + v[mid]) / 2;
            for (const r of rids) { if (sc[r] > med) st[r].w++; else if (sc[r] < med) st[r].l++; else st[r].t++; } }
        }
        seeds = seedTeams(st); alive = new Set(seeds); startR = 0;
      }
      const seedOf = {}; seeds.forEach((r, i) => { seedOf[r] = i + 1; });
      for (const r of seeds) { const T = tally[r]; T.make++; T.seedSum += seedOf[r]; if (byeSeeds.has(seedOf[r])) T.bye++; }
      // reach[r]: still alive at the start of round r (a bye carries a team into round 2); reach[R] = champion
      for (let r = 0; r <= startR; r++) for (const x of alive) tally[x].reach[r]++;
      for (let r = startR; r < R; r++) {
        const w = o.roundWeeks[r], list = [...alive].filter((x) => r > 0 || !byeSeeds.has(seedOf[x]));
        for (const [a, c] of pairUp(w, list, seedOf, r)) {
          const lk = lockOf(w, a, c), win = lk != null ? lk : PS[w][a][s] >= PS[w][c][s] ? a : c;
          alive.delete(win === a ? c : a);
        }
        for (const x of alive) tally[x].reach[r + 1]++;
      }
    }
    // the most likely bracket: expected seeds, then each game to its likelier winner (locks respected)
    let gSeeds;
    if (live) gSeeds = o.bracket.seeds;
    else gSeeds = rids.filter((r) => tally[r].make).sort((a, c) => tally[c].make - tally[a].make).slice(0, nPO)
      .sort((a, c) => tally[a].seedSum / tally[a].make - tally[c].seedSum / tally[c].make);
    const gSeedOf = {}; gSeeds.forEach((r, i) => { gSeedOf[r] = i + 1; });
    let gAlive = new Set(live ? o.bracket.alive : gSeeds);
    const rounds = [];
    for (let r = live ? o.bracket.fromRound : 0; r < R; r++) {
      const w = o.roundWeeks[r], list = [...gAlive].filter((x) => r > 0 || !byeSeeds.has(gSeedOf[x]));
      const games = pairUp(w, list, gSeedOf, r).map(([a, c]) => {
        const lk = lockOf(w, a, c), pa = pWin(w, a, c), winner = lk != null ? lk : pa >= 0.5 ? a : c;
        gAlive.delete(winner === a ? c : a);
        return { a, c, pa, winner, locked: lk != null };
      });
      rounds.push({ r, w, games, byes: r === 0 ? [...gAlive].filter((x) => byeSeeds.has(gSeedOf[x])) : [] });
    }
    const T0 = (rid) => b.teams.find((t) => t.rid === rid) || {};
    const out = rids.map((rid) => { const T = tally[rid], t = T0(rid);
      return { rid, name: t.name, owner: t.owner, avatar: t.avatar || "", make: T.make / N, bye: T.bye / N, reach: T.reach.map((x) => x / N), title: T.reach[R] / N,
        avgSeed: T.make ? T.seedSum / T.make : null, seed: live ? (o.bracket.seeds.indexOf(rid) + 1 || null) : null, alive: live ? o.bracket.alive.includes(rid) : null }; })
      .sort((x, y) => y.title - x.title || (y.reach[R - 1] || 0) - (x.reach[R - 1] || 0) || y.make - x.make);
    return { teams: out, rounds, R, roundWeeks: o.roundWeeks, sims: N, live, seeds: gSeeds, byeSeeds: [...byeSeeds], pWin };
  }

  /* ---------------- weather (Start or Sit) ----------------
     Where each game is played comes from Sleeper's NFL schedule (the home team's stadium). Domes and
     retractable roofs (assumed closed in bad weather) get no weather. Outdoor games use the National
     Weather Service hourly grid forecast (api.weather.gov: free, no key, US only, about 7 days ahead). */
  const STADIUMS = {
    ARI: ["State Farm Stadium", 33.5276, -112.2626, "retractable", "America/Phoenix"],
    ATL: ["Mercedes-Benz Stadium", 33.7554, -84.4008, "retractable", "America/New_York"],
    BAL: ["M&T Bank Stadium", 39.2780, -76.6227, "open", "America/New_York"],
    BUF: ["Highmark Stadium", 42.7738, -78.7870, "open", "America/New_York"],
    CAR: ["Bank of America Stadium", 35.2258, -80.8528, "open", "America/New_York"],
    CHI: ["Soldier Field", 41.8623, -87.6167, "open", "America/Chicago"],
    CIN: ["Paycor Stadium", 39.0955, -84.5161, "open", "America/New_York"],
    CLE: ["Huntington Bank Field", 41.5061, -81.6995, "open", "America/New_York"],
    DAL: ["AT&T Stadium", 32.7473, -97.0945, "retractable", "America/Chicago"],
    DEN: ["Empower Field at Mile High", 39.7439, -105.0201, "open", "America/Denver"],
    DET: ["Ford Field", 42.3400, -83.0456, "dome", "America/Detroit"],
    GB: ["Lambeau Field", 44.5013, -88.0622, "open", "America/Chicago"],
    HOU: ["NRG Stadium", 29.6847, -95.4107, "retractable", "America/Chicago"],
    IND: ["Lucas Oil Stadium", 39.7601, -86.1639, "retractable", "America/Indiana/Indianapolis"],
    JAX: ["EverBank Stadium", 30.3239, -81.6373, "open", "America/New_York"],
    KC: ["GEHA Field at Arrowhead Stadium", 39.0489, -94.4839, "open", "America/Chicago"],
    LV: ["Allegiant Stadium", 36.0909, -115.1833, "dome", "America/Los_Angeles"],
    LAC: ["SoFi Stadium", 33.9535, -118.3392, "dome", "America/Los_Angeles"],
    LAR: ["SoFi Stadium", 33.9535, -118.3392, "dome", "America/Los_Angeles"],
    MIA: ["Hard Rock Stadium", 25.9580, -80.2389, "open", "America/New_York"],
    MIN: ["U.S. Bank Stadium", 44.9737, -93.2575, "dome", "America/Chicago"],
    NE: ["Gillette Stadium", 42.0909, -71.2643, "open", "America/New_York"],
    NO: ["Caesars Superdome", 29.9511, -90.0812, "dome", "America/Chicago"],
    NYG: ["MetLife Stadium", 40.8135, -74.0745, "open", "America/New_York"],
    NYJ: ["MetLife Stadium", 40.8135, -74.0745, "open", "America/New_York"],
    PHI: ["Lincoln Financial Field", 39.9008, -75.1675, "open", "America/New_York"],
    PIT: ["Acrisure Stadium", 40.4468, -80.0158, "open", "America/New_York"],
    SF: ["Levi's Stadium", 37.4030, -121.9700, "open", "America/Los_Angeles"],
    SEA: ["Lumen Field", 47.5952, -122.3316, "open", "America/Los_Angeles"],
    TB: ["Raymond James Stadium", 27.9759, -82.5033, "open", "America/New_York"],
    TEN: ["Nissan Stadium", 36.1665, -86.7713, "open", "America/Chicago"],
    WAS: ["Northwest Stadium", 38.9077, -76.8645, "open", "America/New_York"],
  };
  // Effect per factor as [QB, WR/TE, RB, DEF, K] fractions; factors add up to the cap.
  // QB / WR / TE / RB / K are penalties (scores go down); DEF is a bonus (bad weather helps defenses).
  // Kickers feel wind the most: misses and fewer long tries.
  const WX = {
    wind: [[28, [0.22, 0.19, 0.03, 0.16, 0.25]], [23, [0.15, 0.13, 0.02, 0.12, 0.17]], [18, [0.09, 0.08, 0.01, 0.07, 0.10]], [12, [0.04, 0.03, 0, 0.03, 0.04]]],   // mph, worst first
    lightRain: [0.02, 0.02, 0.01, 0.02, 0.03], heavyRain: [0.06, 0.06, 0.03, 0.05, 0.08],
    lightSnow: [0.03, 0.03, 0.01, 0.03, 0.04], heavySnow: [0.08, 0.07, 0.04, 0.07, 0.10],
    cold: [0.02, 0.02, 0, 0.02, 0.04],
    cap: [0.25, 0.22, 0.05, 0.20, 0.30],
    // thresholds over a ~4-hour game: inches of rain / snow, °F
    rainLight: 0.05, rainHeavy: 0.30, snowLight: 0.2, snowHeavy: 1.5, coldF: 20, gustOver: 10,
  };
  const wxCol = (pos) => (pos === "QB" ? 0 : pos === "RB" ? 2 : pos === "DEF" ? 3 : pos === "K" ? 4 : 1);
  // summary: { wind, gust, rainIn, snowIn, tempF } -> { pct (0-1), parts: [label...] } for one position
  // (a penalty for QB/RB/WR/TE, a bonus for DEF: the caller decides the sign)
  function weatherPenalty(sum, pos) {
    if (!sum) return { pct: 0, parts: [] };
    const c = wxCol(pos), parts = [];
    let pct = 0;
    const wind = Math.max(num(sum.wind), num(sum.gust) - WX.gustOver);     // strong gusts count too
    const wt = WX.wind.find(([mph]) => wind >= mph);
    if (wt) { pct += wt[1][c]; parts.push(num(sum.gust) - WX.gustOver > num(sum.wind) ? `gusts ${Math.round(num(sum.gust))} mph` : `wind ${Math.round(wind)} mph`); }
    if (num(sum.snowIn) >= WX.snowHeavy) { pct += WX.heavySnow[c]; parts.push("heavy snow"); }
    else if (num(sum.snowIn) >= WX.snowLight) { pct += WX.lightSnow[c]; parts.push("snow"); }
    else if (num(sum.rainIn) >= WX.rainHeavy) { pct += WX.heavyRain[c]; parts.push("heavy rain"); }
    else if (num(sum.rainIn) >= WX.rainLight) { pct += WX.lightRain[c]; parts.push("rain"); }
    if (sum.tempF !== null && sum.tempF !== undefined && sum.tempF < WX.coldF) { pct += WX.cold[c]; parts.push(`${Math.round(sum.tempF)}°F`); }
    return { pct: Math.min(pct, WX.cap[c]), parts };
  }
  // Sleeper's NFL schedule -> { week: { TEAM: { home, away, date, kickoff (ms or null) } } }
  async function loadSchedule(net, season) {
    let data = null;
    for (const h of HOSTS) { try { data = await net.fetchJson(`${h}/schedule/nfl/regular/${season}`); if (data) break; } catch (e) { /* next host */ } }
    let items = data;
    if (data && !Array.isArray(data) && typeof data === "object") items = data.games || data.schedule || Object.values(data);
    const out = {};
    for (const g of items || []) {
      if (!g || typeof g !== "object") continue;
      const week = Math.trunc(num(g.week)), home = String(g.home || g.home_team || "").toUpperCase(), away = String(g.away || g.away_team || "").toUpperCase();
      if (!week || !home || !away) continue;
      let kickoff = null;
      for (const k of ["start_time", "kickoff", "game_time", "datetime", "start"]) {
        const v = g[k];
        if (v === undefined || v === null || v === "") continue;
        const t = typeof v === "number" ? (v < 1e12 ? v * 1000 : v) : Date.parse(v);
        if (Number.isFinite(t)) { kickoff = t; break; }
      }
      const date = g.date ? String(g.date).slice(0, 10) : kickoff ? new Date(kickoff).toISOString().slice(0, 10) : null;
      const venue = g.venue || g.location || g.stadium || g.site || "";
      const game = { home, away, date, kickoff, week, season: String(season), venue: typeof venue === "string" ? venue : "", neutral: !!(g.neutral || g.neutral_site || g.is_neutral), status: String(g.status || "") };
      out[week] = out[week] || {};
      out[week][home] = game; out[week][away] = game;
    }
    return out;
  }
  /* Kickoff times, venues and indoor / neutral-site flags from ESPN's public scoreboard (free, no key, works
     from the browser). Sleeper's schedule only has dates. Adds { kickoff, espn } to the week's games in `sched`
     (and adds games Sleeper's schedule is missing). Returns how many games got a kickoff time. */
  const ESPN_ABBR = { WSH: "WAS", JAC: "JAX", LA: "LAR", OAK: "LV", SD: "LAC" };
  async function addKickoffs(net, sched, season, week) {
    let d;
    try { d = await net.fetchJson(`https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=${season}&seasontype=2&week=${week}`); }
    catch (e) { return 0; }
    sched[week] = sched[week] || {};
    let n = 0;
    for (const e of (d && d.events) || []) {
      const c = (e.competitions || [])[0];
      if (!c) continue;
      const side = {};
      for (const x of c.competitors || []) { const a = String((x.team && x.team.abbreviation) || "").toUpperCase(); side[x.homeAway] = ESPN_ABBR[a] || a; }
      if (!side.home || !side.away) continue;
      const t = Date.parse(e.date || c.date || "");
      const v = c.venue || {}, addr = v.address || {};
      const espn = { venue: v.fullName || "", city: addr.city || "", country: addr.country || "", indoor: v.indoor === true, neutral: !!c.neutralSite };
      let g = sched[week][side.home];
      if (!g || g.away !== side.away) {                 // missing from Sleeper's schedule (or listed differently)
        g = { home: side.home, away: side.away, date: Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null, kickoff: null, week, season: String(season), venue: "", neutral: false };
        sched[week][side.home] = g; sched[week][side.away] = g;
      }
      if (Number.isFinite(t)) { g.kickoff = t; n++; }
      g.espn = espn;
      const state = c.status && c.status.type && c.status.type.state;      // "pre" | "in" | "post"
      if (state === "in") g.status = "in_game"; else if (state === "post") g.status = "complete";
    }
    return n;
  }

  // has this game kicked off? (players in it can't be picked up or moved in Sleeper any more)
  function gameLocked(game, now = Date.now()) {
    if (!game) return false;
    if (game.kickoff && now >= game.kickoff) return true;
    return /in_game|in_progress|live|complete|final|closed/i.test(game.status || "");
  }

  /* Games not at the home team's stadium. The NWS only covers the US, and the schedule lists a "home" team
     even abroad, so these get no weather. Update each spring when the NFL announces the season's
     international games: [week, team, team, venue]. */
  const INTERNATIONAL = {
    2026: [
      [1, "SF", "LAR", "Melbourne Cricket Ground, Melbourne"],
      [3, "BAL", "DAL", "Maracanã, Rio de Janeiro"],
      [4, "IND", "WAS", "Tottenham Hotspur Stadium, London"],
      [5, "PHI", "JAX", "Tottenham Hotspur Stadium, London"],
      [6, "JAX", "HOU", "Wembley Stadium, London"],
      [7, "PIT", "NO", "Stade de France, Paris"],
      [9, "CIN", "ATL", "Santiago Bernabéu, Madrid"],
      [11, "MIN", "SF", "Estadio Banorte, Mexico City"],
      // Munich (week 10) is left out: sources disagreed on the teams and date
    ],
  };
  // -> venue text if this game is abroad or at a neutral site, else ""
  function awayFromHome(game) {
    const x = game.espn;
    if (x && x.country && !/^(usa|united states)$/i.test(x.country)) return [x.venue, x.city].filter(Boolean).join(", ") || x.country;
    if (x && x.neutral) return x.venue || "a neutral site";
    const list = INTERNATIONAL[game.season] || [];
    const hit = list.find(([w, a, b]) => w === game.week && [a, b].includes(game.home) && [a, b].includes(game.away));
    if (hit) return hit[3];
    if (game.neutral) return game.venue || "a neutral site";
    if (game.venue && STADIUMS[game.home] && !game.venue.toLowerCase().includes(STADIUMS[game.home][0].toLowerCase().split(" ")[0])) {
      if (/london|wembley|tottenham|munich|frankfurt|berlin|madrid|paris|mexico|s[ãa]o paulo|rio|melbourne|dublin/i.test(game.venue)) return game.venue;
    }
    if (game.kickoff) {                         // a Sunday kickoff before 11 AM Eastern only happens overseas
      const et = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", hourCycle: "h23" }).formatToParts(new Date(game.kickoff));
      const wd = (et.find((x) => x.type === "weekday") || {}).value, hr = +((et.find((x) => x.type === "hour") || {}).value);
      if (wd === "Sun" && hr < 11) return "an international game (early kickoff)";
    }
    return "";
  }
  // hours (UTC ms) to look at: 4 hours from kickoff, or 1 PM to midnight Eastern on game day when the time is unknown
  function gameHours(game) {
    if (game.kickoff) return Array.from({ length: 4 }, (_, i) => game.kickoff + i * 3600e3);
    if (!game.date) return [];
    const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });
    const base = Date.parse(game.date + "T12:00:00Z"), out = [];
    for (let h = -6; h < 30; h++) {
      const t = base + h * 3600e3, parts = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
      if (`${parts.year}-${parts.month}-${parts.day}` === game.date && +parts.hour >= 13 && +parts.hour <= 23) out.push(t);
    }
    return out;
  }
  // NWS gridpoint layer -> value at UTC hour t (validTime is "start/PTnH")
  function layerAt(layer, t, perHour) {
    for (const v of (layer && layer.values) || []) {
      const [st, dur] = String(v.validTime).split("/");
      const a = Date.parse(st);
      const m = /P(?:(\d+)D)?T?(?:(\d+)H)?/.exec(dur || "") || [];
      const hrs = (num(m[1]) * 24 + num(m[2])) || 1;
      if (t >= a && t < a + hrs * 3600e3) return v.value === null ? null : perHour ? num(v.value) / hrs : num(v.value);
    }
    return null;
  }
  const kmh = (layer, x) => (layer && /km_h/.test(layer.uom || "") ? x * 0.621371 : layer && /m_s/.test(layer.uom || "") ? x * 2.23694 : x);
  /* One game's weather. -> { kind: "indoor"|"forecast"|"none", note, stadium, sum } */
  // stadium -> forecast-grid lookups, cached per data source (the sample's fake weather service must never
  // leak into a real league's lookups), failures not cached; one retry, since the weather service hiccups
  const pointCaches = new WeakMap();
  async function nwsJson(net, url) {
    try { return await net.fetchJson(url); }
    catch (e) { await new Promise((r) => setTimeout(r, 600)); return net.fetchJson(url); }
  }
  async function gameWeather(net, game, now = Date.now()) {
    const abroad = awayFromHome(game);
    if (abroad) return { kind: "none", note: `Played at ${abroad}: no forecast`, international: true };
    const st = STADIUMS[game.home];
    if (!st) return { kind: "none", note: "Stadium unknown" };
    const [name, lat, lon, roof] = st;
    if (roof !== "open") return { kind: "indoor", note: roof === "dome" ? "Dome" : "Retractable roof", stadium: name };
    if (game.espn && game.espn.indoor) return { kind: "indoor", note: "Indoors", stadium: name };   // trust ESPN only when it says indoor
    const hours = gameHours(game);
    if (!hours.length) return { kind: "none", note: "Game date unknown", stadium: name };
    if (hours[0] > now + 7 * 864e5) return { kind: "none", note: "Forecast not out yet", stadium: name };
    if (hours[hours.length - 1] < now - 3 * 3600e3) return { kind: "none", note: "Game played", stadium: name };
    try {
      const key = `${lat},${lon}`;
      if (!pointCaches.has(net)) pointCaches.set(net, {});
      const cache = pointCaches.get(net);
      if (!cache[key]) cache[key] = nwsJson(net, `https://api.weather.gov/points/${lat.toFixed(4)},${lon.toFixed(4)}`).catch((e) => { delete cache[key]; throw e; });
      const pt = await cache[key];
      const url = pt && pt.properties && pt.properties.forecastGridData;
      if (!url) throw new Error("no grid");
      const g = (await nwsJson(net, url)).properties || {};
      // weather over one 4-hour game window
      const summarize = (block) => {
        const wind = [], gust = [], temp = [];
        let rain = 0, snow = 0, seen = 0;
        for (const t of block) {
          const w = layerAt(g.windSpeed, t), gu = layerAt(g.windGust, t), tc = layerAt(g.temperature, t);
          const q = layerAt(g.quantitativePrecipitation, t, true), sn = layerAt(g.snowfallAmount, t, true);
          if (w !== null) { wind.push(kmh(g.windSpeed, w)); seen++; }
          if (gu !== null) gust.push(kmh(g.windGust, gu));
          if (tc !== null) temp.push(/degF/.test(g.temperature.uom || "") ? tc : tc * 9 / 5 + 32);
          if (q !== null) rain += q / 25.4;          // mm -> inches
          if (sn !== null) snow += sn / 25.4;
        }
        return seen ? { wind: mean(wind), gust: gust.length ? Math.max(...gust) : 0, rainIn: rain, snowIn: snow, tempF: temp.length ? Math.min(...temp) : null, start: block[0] } : null;
      };
      // kickoff known: that window. Unknown: every 4-hour window from 1 PM to midnight Eastern that hasn't
      // started yet, and the worst one counts (night games used to get their rain spread over the whole day)
      let blocks = [];
      if (game.kickoff) blocks = [hours];
      else for (let i = 0; i + 4 <= hours.length; i++) blocks.push(hours.slice(i, i + 4));
      const ahead = blocks.filter((b) => b[0] >= now - 1800e3);
      if (ahead.length) blocks = ahead;
      let sum = null, worst = -1;
      for (const b of blocks) {
        const x = summarize(b);
        if (!x) continue;
        const score = weatherPenalty(x, "QB").pct + 1e-3 * (x.rainIn + x.snowIn + x.wind / 100);
        if (score > worst) { worst = score; sum = x; }
      }
      if (!sum) return { kind: "none", note: "No forecast for game time", stadium: name };
      return { kind: "forecast", stadium: name, sum, timeKnown: !!game.kickoff };
    } catch (e) {
      return { kind: "none", note: "Forecast unavailable", stadium: name };
    }
  }

  // every game of one week -> { HOME_TEAM: weather info }
  async function weekWeather(net, schedWeek) {
    const games = [...new Set(Object.values(schedWeek || {}))], out = {};
    await Promise.all(games.map(async (g) => { out[g.home] = await gameWeather(net, g); }));
    return out;
  }
  // a team's game and its weather from weekWeather() -> { game, info }
  function teamWeather(schedWeek, wxWeek, team) {
    const game = schedWeek && schedWeek[String(team || "").toUpperCase()];
    return { game, info: game && wxWeek ? wxWeek[game.home] : null };
  }

  /* ---------------- league analysis: median and all-play standings, every season ----------------
     Seasons are linked through Sleeper's previous_league_id. Only finished regular-season weeks count.
     All-time totals follow the manager (Sleeper user), not the roster slot, so they survive renumbering. */
  async function loadLeagueHistory(net, leagueId, say = () => {}) {
    say("Finding every season of your league…");
    const state = await net.fetchJson(`${API}/state/nfl`).catch(() => ({}));
    const chain = [];
    let id = String(leagueId);
    const seen = new Set();
    while (id && id !== "0" && !seen.has(id) && chain.length < 20) {
      seen.add(id);
      let lg = null;
      try { lg = await net.fetchJson(`${API}/league/${id}`); } catch (e) { if (!chain.length) throw e; }
      if (!lg || typeof lg !== "object" || !lg.settings) {
        if (!chain.length) throw new Error("That league was not found or is not public. Check the league ID.");
        break;
      }
      chain.push(lg);
      id = lg.previous_league_id ? String(lg.previous_league_id) : null;
    }
    // every season's scores at once (the chain itself has to be walked one season at a time)
    let done = 0;
    const total = chain.length + 1;
    say(`Found ${chain.length} season${chain.length === 1 ? "" : "s"}. Reading scores…`, 2, total);
    const seasons = await Promise.all(chain.map(async (lg) => {
      const lid = String(lg.league_id || leagueId);
      const season = String(lg.season);
      const st = lg.settings || {};
      const regEnd = (num(st.playoff_week_start, 15) || 15) - 1;
      // lastDone: last finished regular-season week; playDone: last finished week of any kind, playoffs included (99 = all)
      let lastDone = regEnd, pending = 0, playDone = 99;
      if (season === String(state.season) && lg.status !== "complete") {
        if (state.season_type === "regular") {
          const W = Math.trunc(num(state.week, 1));
          playDone = W - 1;
          // after MNF: every game of Sleeper's current week is final, so count it now (not during the week)
          if (W >= 1 && await nflWeekFinal(net, season, W)) playDone = W;
          lastDone = Math.max(0, Math.min(regEnd, playDone));
          pending = lastDone < regEnd ? lastDone + 1 : 0;
        }
        else if (state.season_type === "pre" || lg.status === "pre_draft" || lg.status === "drafting") lastDone = playDone = 0;
      }
      // a season that can't be read stops the load with a message, instead of quietly going missing
      const failed = () => { throw new Error(`Sleeper didn't send all of the ${season} season. Press Run to try again.`); };
      const [users, rosters] = await Promise.all([
        net.fetchJson(`${API}/league/${lid}/users`).catch(failed), net.fetchJson(`${API}/league/${lid}/rosters`).catch(failed),
      ]);
      if (!Array.isArray(rosters) || !rosters.length) failed();
      const um = {};
      for (const u of users || []) um[u.user_id] = u;
      const teams = (rosters || []).map((r) => {
        const u = um[r.owner_id] || {};
        return { rid: r.roster_id, key: r.owner_id ? String(r.owner_id) : `${lid}:${r.roster_id}`,
          name: (u.metadata && u.metadata.team_name) || u.display_name || `Team ${r.roster_id}`, owner: u.display_name || "",
          // team picture set in this league, else the manager's Sleeper profile picture
          avatar: avatarOf(u) };
      });
      const wk = [];
      for (let w = 1; w <= lastDone; w++) wk.push(w);
      const weeks = (await Promise.all(wk.map(async (w) => {
        let rows = [];
        try { rows = (await net.fetchJson(`${API}/league/${lid}/matchups/${w}`)) || []; } catch (e) { failed(); }
        rows = rows.map((r) => {
          let bb = null;                                    // best bench player's points (Hall of Fame badges)
          if (r.players_points && Array.isArray(r.starters)) {
            const st = new Set(r.starters.map(String));
            for (const [p, v] of Object.entries(r.players_points)) if (!st.has(String(p))) bb = Math.max(bb === null ? -Infinity : bb, num(v));
          }
          return { rid: r.roster_id, pts: num(r.points), mid: r.matchup_id, bb };
        });
        return rows.some((r) => r.pts !== 0) ? { w, rows } : null;
      }))).filter(Boolean);
      done++;
      say(`Read ${done} of ${chain.length} season${chain.length === 1 ? "" : "s"}…`, Math.min(total, done + 1), total);
      return { season, leagueId: lid, name: lg.name || "", teams, weeks, regEnd, lastDone, playDone, pending,
        sleeperMedian: !!st.league_average_match, current: lg === chain[0], status: lg.status || "",
        playoffWeekStart: num(st.playoff_week_start, regEnd + 1) || regEnd + 1, playoffTeams: num(st.playoff_teams, 0),
        waiverBudget: num(st.waiver_budget, 0), rosterSettings: Object.fromEntries((rosters || []).map((r) => [r.roster_id, r.settings || {}])) };
    }));
    return { seasons, notes: [] };
  }

  // seasons: subset of loadLeagueHistory().seasons. One row per manager.
  // opts.only: Set of manager keys to keep (e.g. current members); ranks are among the kept rows.
  function analyzeSeasons(seasons, opts = {}) {
    const acc = {};
    const order = seasons.slice().sort((a, b) => +a.season - +b.season);      // oldest first: newest name wins
    for (const s of order) {
      const byRid = {};
      for (const t of s.teams) {
        byRid[t.rid] = t;
        const a = acc[t.key] || (acc[t.key] = { key: t.key, seasons: new Set(), games: 0, w: 0, l: 0, t: 0, pf: 0, pa: 0,
          mw: 0, ml: 0, mt: 0, aw: 0, al: 0, at: 0, xw: 0, weeksHigh: 0, weeksLow: 0, wk: 0 });
        a.name = t.name; a.owner = t.owner;
      }
      for (const wk of s.weeks) {
        const rows = wk.rows.filter((r) => byRid[r.rid]);
        if (rows.length < 2) continue;
        const sorted = rows.map((r) => r.pts).sort((x, y) => x - y);
        const n = sorted.length, med = n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
        const hi = sorted[n - 1], lo = sorted[0];
        const byM = {};
        for (const r of rows) if (r.mid != null) (byM[r.mid] = byM[r.mid] || []).push(r);
        for (const r of rows) {
          const a = acc[byRid[r.rid].key];
          a.seasons.add(s.season);
          a.pf += r.pts; a.wk++;
          if (r.pts > med) a.mw++; else if (r.pts < med) a.ml++; else a.mt++;
          let beat = 0, tie = 0;
          for (const o of rows) if (o !== r) { if (r.pts > o.pts) beat++; else if (r.pts === o.pts) tie++; }
          a.aw += beat; a.at += tie; a.al += n - 1 - beat - tie;
          a.xw += (beat + 0.5 * tie) / (n - 1);
          if (r.pts === hi) a.weeksHigh++;
          if (r.pts === lo) a.weeksLow++;
        }
        for (const pair of Object.values(byM)) {
          if (pair.length !== 2) continue;
          const [x, y] = pair, ax = acc[byRid[x.rid].key], ay = acc[byRid[y.rid].key];
          ax.games++; ay.games++; ax.pa += y.pts; ay.pa += x.pts;
          if (x.pts > y.pts) { ax.w++; ay.l++; } else if (y.pts > x.pts) { ay.w++; ax.l++; } else { ax.t++; ay.t++; }
        }
      }
    }
    const pct = (w, l, t) => (w + l + t ? (w + 0.5 * t) / (w + l + t) : 0);
    const rows = Object.values(acc).filter((a) => a.seasons.size && (!opts.only || opts.only.has(a.key))).map((a) => ({ ...a, seasons: a.seasons.size,
      h2hPct: pct(a.w, a.l, a.t), medPct: pct(a.mw, a.ml, a.mt),
      cw: a.w + a.mw, cl: a.l + a.ml, ct: a.t + a.mt, combPct: pct(a.w + a.mw, a.l + a.ml, a.t + a.mt),
      allPct: pct(a.aw, a.al, a.at), luck: a.w + 0.5 * a.t - a.xw,
      pfPg: a.wk ? a.pf / a.wk : 0, paPg: a.games ? a.pa / a.games : 0,      // per game, so all-time managers compare fairly
      medLuck: a.w + 0.5 * a.t - (a.mw + 0.5 * a.mt) }));     // real wins minus wins vs the median
    const h2hOrder = rows.slice().sort((a, b) => b.h2hPct - a.h2hPct || b.pf - a.pf);
    h2hOrder.forEach((r, i) => { r.h2hRank = i + 1; });
    const median = rows.slice().sort((a, b) => b.combPct - a.combPct || b.pf - a.pf);
    median.forEach((r, i) => { r.medRank = i + 1; });
    const allPlay = rows.slice().sort((a, b) => b.allPct - a.allPct || b.pf - a.pf);
    allPlay.forEach((r, i) => { r.allRank = i + 1; });
    const weeks = seasons.reduce((n, s) => n + s.weeks.length, 0);
    return { median, allPlay, weeks };
  }

  /* ---------------- trades ---------------- */
  const DEPTH = [1, 0.85, 0.72, 0.62, 0.55];   // extra pieces count for less: you can only start so many
  const sideValue = (vals) => vals.slice().sort((a, b) => b - a).reduce((s, v, i) => s + v * DEPTH[Math.min(i, DEPTH.length - 1)], 0);
  // value balance only (fast): who gets more and by how much. Positive lean = good for the left team.
  function tradeBalance(vals, aGives, bGives) {
    const P = vals.players;
    const aGet = sideValue(bGives.map((p) => P[p] ? P[p].value : 0));
    const bGet = sideValue(aGives.map((p) => P[p] ? P[p].value : 0));
    const big = Math.max(aGet, bGet);
    const lean = big > 0 ? (aGet - bGet) / big : 0;
    const mag = Math.abs(lean);
    const level = !aGives.length && !bGives.length ? "empty" : mag < 0.08 ? "even" : mag < 0.2 ? "slight" : mag < 0.38 ? "favors" : "fleece";
    return { aGet, bGet, lean, level };
  }
  /* Players who would even out the trade: the side getting more value should add one more piece.
     -> { side: "a"|"b", even: [pid...] (best first), closest: pid|null } or null when there's nothing to suggest.
     pools: { a: [pid...], b: [pid...] } = what each side could still add (its roster, plus picks in dynasty). */
  function tradeSuggestions(vals, aGives, bGives, pools) {
    const now = tradeBalance(vals, aGives, bGives);
    if (now.level === "empty" || now.level === "even") return null;
    const side = now.lean > 0 ? "a" : "b";                 // left gets more -> left adds
    const gives = side === "a" ? aGives : bGives;
    const tries = (pools[side] || []).filter((p) => !gives.includes(p) && vals.players[p] && vals.players[p].value > 0).map((p) => {
      const t = side === "a" ? tradeBalance(vals, aGives.concat(p), bGives) : tradeBalance(vals, aGives, bGives.concat(p));
      return { pid: p, lean: t.lean, level: t.level };
    });
    const even = tries.filter((x) => x.level === "even").sort((x, y) => Math.abs(x.lean) - Math.abs(y.lean)).map((x) => x.pid);
    let closest = null;
    if (!even.length) {
      const better = tries.filter((x) => Math.abs(x.lean) < Math.abs(now.lean)).sort((x, y) => Math.abs(x.lean) - Math.abs(y.lean))[0];
      closest = better ? better.pid : null;
    }
    return even.length || closest ? { side, even, closest } : null;
  }
  // left gives `aGives`, right gives `bGives` (pid lists). Positive lean = good for the left team.
  function evaluateTrade(b, vals, aRid, bRid, aGives, bGives) {
    const P = vals.players, team = (rid) => b.teams.find((t) => t.rid === rid);
    const { aGet, bGet, lean, level } = tradeBalance(vals, aGives, bGives);
    const isPick = (p) => String(p).startsWith("pick:");
    const impact = (rid, gives, gets) => {
      const t = team(rid);
      if (!t) return null;
      const base = t.players.filter((p) => !t.taxi.has(p));
      const after = base.filter((p) => !gives.includes(p)).concat(gets.filter((p) => !isPick(p)));
      const before = lineupStrength(b, vals, base, 99), now = lineupStrength(b, vals, after, 99);
      const spots = gets.filter((p) => !isPick(p)).length - gives.filter((p) => !isPick(p)).length;
      const drops = spots > 0 ? after.filter((p) => !t.reserve.has(p)).map((p) => P[p] || { pid: p, name: p, value: 0 })
        .sort((x, y) => x.value - y.value).slice(0, spots).map((p) => p.name) : [];
      return { before, after: now, delta: now - before, drops };
    };
    return { aGet, bGet, lean, level, a: impact(aRid, aGives, bGives), b: impact(bRid, bGives, aGives) };
  }

  /* ---------------- trade analysis (the write-up behind the Analysis button) ----------------
     R = this-season values (lineups, power rankings); V = values used for the trade (dynasty values in
     dynasty leagues). Returns plain data; the page turns it into sentences. The left team is "primary". */
  const RISK_AGE = { QB: 34, RB: 28, WR: 30, TE: 30 };
  function analyzeTrade(b, R, V, aRid, bRid, aGives, bGives) {
    const isPick = (p) => String(p).startsWith("pick:");
    const teamOf = (rid) => b.teams.find((t) => t.rid === rid);
    const ta = teamOf(aRid), tb = teamOf(bRid);
    const P = (pid) => V.players[pid] || R.players[pid] || { pid, name: pid, pos: "?", value: 0, rate: 0 };
    const playing = (t) => t.players.filter((p) => !t.taxi.has(p));
    const swap = (t, gives, gets) => playing(t).filter((p) => !gives.includes(p)).concat(gets.filter((p) => !isPick(p)));
    const rosters = { before: {}, after: {} };
    for (const t of b.teams) { rosters.before[t.rid] = playing(t); rosters.after[t.rid] = playing(t); }
    rosters.after[aRid] = swap(ta, aGives, bGives); rosters.after[bRid] = swap(tb, bGives, aGives);
    const ev = evaluateTrade(b, V, aRid, bRid, aGives, bGives);

    // starting lineup on each player's rest-of-season weekly rate
    const starters = (pids) => {
      const pool = pids.map((pid) => R.players[pid]).filter((p) => p && p.pos !== "PICK").map((p) => ({ pid: p.pid, pts: p.rate * (p.avail == null ? 1 : p.avail), pos: p.pos }));
      const lu = bestLineup(pool, b.slots, R.repl);
      return { total: lu.total, set: new Set(lu.used.map((x) => x.pid)) };
    };
    const lineup = (rid) => {
      const s0 = starters(rosters.before[rid]), s1 = starters(rosters.after[rid]);
      const pick = (set, other) => [...set].filter((p) => !other.has(p)).map((pid) => { const p = R.players[pid]; return { pid, name: p.name, pos: p.pos, rate: p.rate * (p.avail == null ? 1 : p.avail) }; }).sort((x, y) => y.rate - x.rate);
      return { into: pick(s1.set, s0.set), outOf: pick(s0.set, s1.set),
        nextWeek: b.remaining.length ? lineupStrength(b, R, rosters.after[rid], 1) - lineupStrength(b, R, rosters.before[rid], 1) : 0,
        rest: (rid === aRid ? ev.a : ev.b).delta, drops: (rid === aRid ? ev.a : ev.b).drops };
    };

    // position groups: value of the players a team can start at each spot, ranked across the league
    const need = { QB: 0, RB: 0, WR: 0, TE: 0 };
    for (const sl of b.slots) {
      if (need[sl] != null) need[sl] += 1;
      else if (sl === "FLEX") { need.RB += 0.5; need.WR += 0.5; }
      else if (sl === "WRRB_FLEX") { need.RB += 0.5; need.WR += 0.5; }
      else if (sl === "REC_FLEX") need.WR += 1;
      else if (sl === "SUPER_FLEX") need.QB += 1;
    }
    const groupValue = (pids, pos) => {
      const k = Math.max(1, Math.ceil(need[pos] + (pos === "RB" || pos === "WR" ? 1 : 0)));
      return pids.map((pid) => V.players[pid]).filter((p) => p && p.pos === pos).map((p) => p.value).sort((x, y) => y - x).slice(0, k).reduce((s2, v) => s2 + v, 0);
    };
    const startable = (pids, pos) => pids.map((pid) => R.players[pid]).filter((p) => p && p.pos === pos && p.rate * (p.avail == null ? 1 : p.avail) > (R.repl[pos] || 0)).length;
    const rankAmong = (which, rid, pos) => {
      const vals = b.teams.map((t) => ({ rid: t.rid, v: groupValue(rosters[which][t.rid], pos) })).sort((x, y) => y.v - x.v);
      return vals.findIndex((x) => x.rid === rid) + 1;
    };
    const groups = (rid) => ["QB", "RB", "WR", "TE"].filter((pos) => need[pos] > 0).map((pos) => ({
      pos, before: rankAmong("before", rid, pos), after: rankAmong("after", rid, pos),
      startableBefore: startable(rosters.before[rid], pos), startableAfter: startable(rosters.after[rid], pos), need: need[pos] }));

    // league picture: power rankings with the trade applied (records and points for don't change)
    const b2 = { ...b, teams: b.teams.map((t) => (t.rid === aRid || t.rid === bRid ? { ...t, players: rosters.after[t.rid].concat([...t.taxi]) } : t)) };
    const pr0 = powerRankings(b, R), pr1 = powerRankings(b2, R);
    const rankIn = (rows, rid) => rows.find((r) => r.rid === rid);
    const league = (rid) => {
      const r0 = rankIn(pr0, rid), r1 = rankIn(pr1, rid);
      const passes = pr1.filter((x) => x.rid !== rid && rankIn(pr0, x.rid).rank < r0.rank && x.rank > r1.rank).map((x) => x.name);
      const passedBy = pr1.filter((x) => x.rid !== rid && rankIn(pr0, x.rid).rank > r0.rank && x.rank < r1.rank).map((x) => x.name);
      return { rank0: r0.rank, rank1: r1.rank, score0: r0.score, score1: r1.score, tier0: r0.tier, tier1: r1.tier, passes, passedBy, record: `${r0.wins}-${r0.losses}${r0.ties ? "-" + r0.ties : ""}` };
    };

    // risks in what each team takes on
    const pws = num((b.league.settings || {}).playoff_week_start, 15) || 15;
    const risks = (rid, gives, gets) => {
      const out = [];
      for (const pid of gets.filter((p) => !isPick(p))) {
        const p = P(pid), r = R.players[pid] || p;
        const st = String(p.injury || "").toLowerCase();
        if (/^(out|ir|pup|sus|doubtful)/.test(st) || st === "injured reserve") out.push({ level: 2, text: `${p.name} is listed ${p.injury}.` });
        else if (st === "questionable") out.push({ level: 1, text: `${p.name} is questionable.` });
        const outW = (r.outWeeks || []).length;
        if (outW >= 2) out.push({ level: 2, text: `${p.name} is projected out ${outW} of the remaining weeks.` });
        const pb = (r.byeWeeks || []).filter((w) => w >= pws);
        if (pb.length) out.push({ level: 1, text: `${p.name} has a bye in week ${pb.join(", ")}, during your fantasy playoffs.` });
        if (p.age && RISK_AGE[p.pos] && p.age >= RISK_AGE[p.pos]) out.push({ level: b.dynasty ? 2 : 1, text: `${p.name} is ${Math.floor(p.age)}, an age when ${p.pos}s usually start to decline.` });
        if ((r.games || 0) > 0 && r.games < 4) out.push({ level: 1, text: `${p.name} has only ${r.games} game${r.games === 1 ? "" : "s"} of track record this season.` });
      }
      const nGive = gives.filter((p) => !isPick(p)).length, nGet = gets.filter((p) => !isPick(p)).length;
      if (nGet >= 1 && nGive > nGet) {
        const star = gets.filter((p) => !isPick(p)).map(P).sort((x, y) => y.value - x.value)[0];
        out.push({ level: 1, text: `More eggs in one basket: ${nGive} players for ${nGet}. If ${star.name} gets hurt, there's less depth behind him.` });
      }
      for (const g of groups(rid)) if (g.startableAfter < Math.ceil(g.need) && g.startableAfter < g.startableBefore)
        out.push({ level: 2, text: `Thin at ${g.pos} after the trade: ${g.startableAfter} startable ${g.pos}${g.startableAfter === 1 ? "" : "s"} for about ${Math.ceil(g.need)} lineup spot${Math.ceil(g.need) === 1 ? "" : "s"}.` });
      return out;
    };

    const A = { rid: aRid, name: ta.name, gets: ev.aGet, gives: ev.bGet, lineup: lineup(aRid), groups: groups(aRid), league: league(aRid), risks: risks(aRid, aGives, bGives) };
    const Bt = { rid: bRid, name: tb.name, gets: ev.bGet, gives: ev.aGet, lineup: lineup(bRid), groups: groups(bRid), league: league(bRid), risks: risks(bRid, bGives, aGives) };

    // recommendation for the left team: lineup matters most for contenders, value and youth for rebuilders
    const n = b.teams.length, contender = A.league.rank0 <= Math.ceil(n / 2);
    const wL = b.dynasty ? (contender ? 0.5 : 0.25) : 0.6, wV = 1 - wL;
    const clamp = (x) => Math.max(-1, Math.min(1, x));
    const lineupScore = clamp(A.lineup.rest / 3), valueScore = clamp(ev.lean * 2.5);
    const riskHit = Math.min(0.45, A.risks.reduce((s2, r) => s2 + (r.level === 2 ? 0.12 : 0.05), 0) - Bt.risks.length * 0);
    const score = wL * lineupScore + wV * valueScore - riskHit;
    const call = score >= 0.45 ? "Do it" : score >= 0.12 ? "Lean yes" : score > -0.12 ? "Toss-up" : score > -0.45 ? "Lean no" : "Don't do it";
    const accept = ev.lean > 0.2 ? "unlikely" : ev.lean > 0.08 ? "maybe" : "likely";
    return { level: ev.level, lean: ev.lean, dynasty: !!b.dynasty, contender, weights: { lineup: wL, value: wV }, score, call, accept, A, B: Bt };
  }

  /* ---------------- sample league (same code path, fake network) ---------------- */
  function makeSampleNet(seed = 20261127, opts = {}) {
    let s = seed;
    const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
    const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
    const FIRST = ["Jalen", "Marcus", "Tyrell", "Devon", "Cole", "Brandon", "Jaylen", "Trey", "Malik", "Austin", "Darius", "Caleb", "Isaiah", "Nico", "Drew", "Kendrick", "Zach", "Andre", "Bryce", "Elijah", "Garrett", "Rashad", "Owen", "Xavier", "Terrell", "Quinn", "Hunter", "Jordan", "Corey", "Mason"];
    const LAST = ["Holloway", "Bridges", "Carter", "Whitfield", "Moreno", "Pruitt", "Dawson", "Kincaid", "Ellison", "Rhodes", "Barlow", "Sutton", "McCray", "Fontaine", "Graves", "Hale", "Ivers", "Jennings", "Lockhart", "Mabry", "Nash", "Oakes", "Pryor", "Quarles", "Ridley", "Sosa", "Tatum", "Upshaw", "Vance", "Wilder"];
    const NFL = ["ARI", "ATL", "BAL", "BUF", "CAR", "CHI", "CIN", "CLE", "DAL", "DEN", "DET", "GB", "HOU", "IND", "JAX", "KC", "LV", "LAC", "LAR", "MIA", "MIN", "NE", "NO", "NYG", "NYJ", "PHI", "PIT", "SF", "SEA", "TB", "TEN", "WAS"];
    const bye = Object.fromEntries(NFL.map((t, i) => [t, 5 + (i % 10)]));
    const players = {}, plist = [];
    const counts = { QB: 40, RB: 80, WR: 100, TE: 40, K: 32 };
    const base = { QB: [19, 3], RB: [16, 4], WR: [15.5, 4], TE: [11, 3], K: [8.5, 1] };
    let id = 1000;
    for (const [pos, n] of Object.entries(counts)) {
      for (let i = 0; i < n; i++) {
        const pid = String(id++);
        const tier = Math.pow(1 - i / n, 1.6);
        const spread = pos === "K" ? [0.8, 0.35] : pos === "QB" ? [0.62, 0.62] : [0.3, 1.0];
        const mu = Math.max(2, base[pos][0] * (spread[0] + spread[1] * tier) + gauss() * base[pos][1] * 0.25);
        const r = rnd();
        const inj = r < 0.04 ? "Out" : r < 0.1 ? "Questionable" : r < 0.12 ? "IR" : r < 0.13 ? "Doubtful" : null;
        const p = { player_id: pid, first_name: FIRST[Math.floor(rnd() * FIRST.length)], last_name: LAST[Math.floor(rnd() * LAST.length)],
          position: pos, fantasy_positions: [pos], team: NFL[Math.floor(rnd() * NFL.length)], injury_status: inj, _mu: mu,
          age: Math.round(21 + rnd() * (pos === "QB" ? 15 : pos === "RB" ? 9 : 12)) };
        p.full_name = p.first_name + " " + p.last_name;
        players[pid] = p; plist.push(p);
      }
    }
    for (const t of NFL) { const p = { player_id: t, first_name: t, last_name: "Defense", full_name: `${t} Defense`, position: "DEF", fantasy_positions: ["DEF"], team: t, _mu: 6 + gauss() * 1.6 }; players[t] = p; plist.push(p); }
    const NAMES = ["Gridiron Grinders", "Waiver Wire Warriors", "Bench Mob", "Fourth and Long", "Taco Tuesday", "The Commissioners", "Hail Mary Hopefuls", "Sunday Funday", "Red Zone Rebels", "Victory Formation", "Blitz Brigade", "Two-Minute Drill"];
    const slots = ["QB", "RB", "RB", "WR", "WR", "TE", "FLEX", "FLEX", "K", "DEF", "BN", "BN", "BN", "BN", "BN", "BN"];
    const byPos = (pos) => plist.filter((p) => p.position === pos).sort((a, b) => b._mu - a._mu);
    const need = { QB: 2, RB: 5, WR: 5, TE: 2, K: 1, DEF: 1 };
    const rosters = NAMES.map((n, i) => ({ roster_id: i + 1, owner_id: "u" + (i + 1), players: [], taxi: [], reserve: [], settings: {} }));
    for (const [pos, k] of Object.entries(need)) {
      const pool = byPos(pos);
      let idx = 0;
      for (let round = 0; round < k; round++) {
        const order = round % 2 ? rosters.slice().reverse() : rosters;
        for (const r of order) { if (idx > 8 && idx + 1 < pool.length && rnd() < 0.08) idx++; r.players.push(pool[Math.min(idx++, pool.length - 1)].player_id); }
      }
    }
    const weeksPlayed = 11, cw = 12;
    const score = (p, w) => (bye[p.team] === w ? 0 : Math.max(0, Math.round((p._mu + gauss() * p._mu * 0.4) * 10) / 10));
    const sched = {};
    for (let w = 1; w <= 14; w++) {
      const ids = rosters.map((r) => r.roster_id).sort(() => rnd() - 0.5);
      sched[w] = []; for (let i = 0; i < ids.length; i += 2) sched[w].push([ids[i], ids[i + 1]]);
    }
    const matchups = {};
    const lineupPts = (r, pts) => {
      const pool = r.players.map((pid) => ({ pid, pts: pts[pid] || 0, pos: players[pid].position }));
      return bestLineup(pool, startSlots(slots), {});
    };
    for (let w = 1; w <= cw; w++) {
      matchups[w] = [];
      sched[w].forEach(([a, c], mi) => {
        for (const rid of [a, c]) {
          const r = rosters[rid - 1];
          const pts = {};
          for (const pid of r.players) {
            const p = players[pid];
            if (w === cw) pts[pid] = rnd() < 0.3 ? score(p, w) : 0;          // week in progress
            else pts[pid] = (p.injury_status === "IR" && w > 6) ? 0 : score(p, w);
          }
          const lu = lineupPts(r, pts);
          matchups[w].push({ roster_id: rid, matchup_id: mi + 1, points: Math.round(lu.total * 100) / 100, players: r.players, players_points: pts,
            starters: lu.used.map((x) => x.pid), starters_points: lu.used.map((x) => x.pts) });
        }
      });
    }
    // final standings through week 11
    const rec = {};
    for (const r of rosters) rec[r.roster_id] = { wins: 0, losses: 0, ties: 0, fpts: 0 };
    for (let w = 1; w <= weeksPlayed; w++) {
      const by = {};
      for (const row of matchups[w]) { rec[row.roster_id].fpts += row.points; (by[row.matchup_id] = by[row.matchup_id] || []).push(row); }
      for (const [a, c] of Object.values(by)) {
        if (a.points > c.points) { rec[a.roster_id].wins++; rec[c.roster_id].losses++; }
        else if (c.points > a.points) { rec[c.roster_id].wins++; rec[a.roster_id].losses++; }
        else { rec[a.roster_id].ties++; rec[c.roster_id].ties++; }
      }
    }
    for (const r of rosters) { const x = rec[r.roster_id]; const cents = Math.round(x.fpts * 100); r.settings = { wins: x.wins, losses: x.losses, ties: x.ties, fpts: Math.floor(cents / 100), fpts_decimal: cents % 100 }; }
    const users = NAMES.map((n, i) => ({ user_id: "u" + (i + 1), display_name: "owner" + (i + 1), metadata: { team_name: n } }));
    const league = { league_id: "sample", previous_league_id: "sample2025", status: "in_season",
      name: opts.dynasty ? "Sample dynasty league" : "Sample league", season: "2026", roster_positions: slots,
      settings: { playoff_week_start: 15, playoff_teams: 7, type: opts.dynasty ? 2 : 0, draft_rounds: 4 },
      scoring_settings: { rec: 1, pass_yd: 0.04, pass_td: 4, rush_yd: 0.1, rush_td: 6, rec_yd: 0.1, rec_td: 6,
        fgm_0_19: 3, fgm_20_29: 3, fgm_30_39: 3, fgm_40_49: 4, fgm_50p: 5, xpm: 1, fgmiss: -1, xpmiss: -1 } };
    // NFL opponents: rotate the teams each week (teams on bye still get a listed opponent; harmless)
    const nflOpp = (team, w) => { const order = NFL.slice(w % 32).concat(NFL.slice(0, w % 32)); const i = order.indexOf(team); return order[i % 2 ? i - 1 : i + 1]; };
    // weekly stats feed: rostered players match their matchup points, everyone else gets a fresh score
    const statsCache = {};
    const statsRows = (w) => {
      if (w > cw) return [];
      if (statsCache[w]) return statsCache[w];
      const known = {};
      for (const row of matchups[w] || []) Object.assign(known, row.players_points);
      return (statsCache[w] = plist.map((p) => {
        const v = p.player_id in known ? known[p.player_id] : (w === cw && rnd() < 0.7) || (p.injury_status === "IR" && w > 6) ? 0 : score(p, w);
        const gp = bye[p.team] === w || (p.injury_status === "IR" && w > 6) || (w === cw && !v) ? 0 : 1;
        return { player_id: p.player_id, team: p.team, opponent: nflOpp(p.team, w), stats: gp ? { gp, pts_ppr: v, ...(p.position === "K" ? kickStats(p, w, v) : {}) } : {} };
      }));
    };
    // a made-up kicking line that adds up to about v points (own hash, so other sample numbers don't change)
    const kickStats = (p, w, v) => {
      let h = ((+p.player_id || 7) * 2654435761 + w * 40503) >>> 0;
      const r = () => { h = (h * 1103515245 + 12345) >>> 0; return (h >>> 8) / 16777216; };
      const st = { fgm_0_19: 0, fgm_20_29: 0, fgm_30_39: 0, fgm_40_49: 0, fgm_50p: 0, fgmiss: 0, fgmiss_50p: 0 };
      st.xpm = Math.min(Math.floor(v), Math.floor(r() * 5)); st.xpa = st.xpm + (r() < 0.06 ? 1 : 0);
      let left = v - st.xpm;
      while (left >= 3) {
        const x = r(), k = left >= 5 && x < 0.16 ? "fgm_50p" : left >= 4 && x < 0.45 ? "fgm_40_49" : x < 0.75 ? "fgm_30_39" : "fgm_20_29";
        st[k]++; left -= k === "fgm_50p" ? 5 : k === "fgm_40_49" ? 4 : 3;
      }
      if (r() < 0.3) { st.fgmiss++; if (r() < 0.4) st.fgmiss_50p++; }
      st.fgm = st.fgm_0_19 + st.fgm_20_29 + st.fgm_30_39 + st.fgm_40_49 + st.fgm_50p; st.fga = st.fgm + st.fgmiss;
      return st;
    };
    const projRows = (w) => plist.map((p) => {
      let v = bye[p.team] === w ? 0 : p._mu * (0.9 + 0.2 * (((+p.player_id || 7) * 9301 + w * 49297) % 233280) / 233280);   // same numbers whatever order weeks are fetched
      if (p.injury_status === "IR" || (p.injury_status === "Out" && w === cw)) v = 0;
      const pl = { first_name: p.first_name, last_name: p.last_name, position: p.position, fantasy_positions: p.fantasy_positions, team: p.team, injury_status: p.injury_status };
      return { player_id: p.player_id, player: pl, team: p.team, opponent: bye[p.team] === w ? null : nflOpp(p.team, w), stats: { pts_ppr: Math.round(v * 10) / 10 } };
    });
    const db = Object.fromEntries(plist.map((p) => { const { _mu, ...rest } = p; return [p.player_id, rest]; }));
    // two finished earlier seasons (league history): same managers, one new manager in 2024, made-up scores
    const past = {};
    for (const [yr, prev] of [["2025", "sample2024"], ["2024", null]]) {
      const pUsers = users.map((u, i) => (yr === "2024" && i === 11 ? { user_id: "u99", display_name: "oldowner", metadata: { team_name: "Gone But Not Forgotten" } }
        : { ...u, metadata: { team_name: `${u.metadata.team_name}${yr === "2024" ? " ’24" : " ’25"}` } }));
      const pRosters = pUsers.map((u, i) => ({ roster_id: i + 1, owner_id: u.user_id, players: [], settings: {} }));
      const lvl = pRosters.map(() => 105 + gauss() * 12);
      const pm = {};
      for (let w = 1; w <= 14; w++) {
        const ids = pRosters.map((r) => r.roster_id).sort(() => rnd() - 0.5);
        pm[w] = [];
        for (let i = 0; i < ids.length; i += 2) for (const rid of [ids[i], ids[i + 1]])
          pm[w].push({ roster_id: rid, matchup_id: i / 2 + 1, points: Math.round((lvl[rid - 1] + gauss() * 22) * 100) / 100 });
        // lineups and player points (this season's rosters, split by a fixed hash so other sample numbers don't change)
        for (const row of pm[w]) {
          const pl = (rosters[row.roster_id - 1] || {}).players || [];
          row.players = pl.slice();
          const wt = pl.map((pid, j) => (j < 9 ? 1 + (((+pid || j) * 2654435761 + w * 97) >>> 0) % 100 / 100 : 0));
          const sum = wt.reduce((a, x) => a + x, 0) || 1;
          row.players_points = Object.fromEntries(pl.map((pid, j) => [pid, Math.round((row.points * wt[j]) / sum * 100) / 100]));
        }
      }
      // final standings, then a 6-team bracket (weeks 15-17) and a 4-team toilet bowl where losers advance
      const st = {};
      for (const r of pRosters) st[r.roster_id] = { w: 0, pf: 0 };
      for (let w = 1; w <= 14; w++) {
        const byM = {};
        for (const row of pm[w]) { (byM[row.matchup_id] = byM[row.matchup_id] || []).push(row); st[row.roster_id].pf += row.points; }
        for (const [a, b] of Object.values(byM)) st[a.points > b.points ? a.roster_id : b.roster_id].w++;
      }
      const order = pRosters.map((r) => r.roster_id).sort((a, b) => st[b].w - st[a].w || st[b].pf - st[a].pf);
      const game = (w, a, b, mid) => {
        let pa = Math.round((lvl[a - 1] + gauss() * 22) * 100) / 100, pb = Math.round((lvl[b - 1] + gauss() * 22) * 100) / 100;
        if (pa === pb) pb += 0.01;
        (pm[w] = pm[w] || []).push({ roster_id: a, matchup_id: mid, points: pa }, { roster_id: b, matchup_id: mid, points: pb });
        return pa > pb ? { w: a, l: b } : { w: b, l: a };
      };
      const [s1, s2, s3, s4, s5, s6] = order, [b9, b10, b11, b12] = order.slice(8);
      const g1 = game(15, s3, s6, 1), g2 = game(15, s4, s5, 2), g3 = game(16, s1, g2.w, 1), g4 = game(16, s2, g1.w, 2);
      const g5 = game(17, g3.w, g4.w, 1), g6 = game(17, g3.l, g4.l, 2);
      const wb = [{ r: 1, m: 1, t1: s3, t2: s6, ...g1 }, { r: 1, m: 2, t1: s4, t2: s5, ...g2 },
        { r: 2, m: 3, t1: s1, t2: g2.w, t2_from: { w: 2 }, ...g3 }, { r: 2, m: 4, t1: s2, t2: g1.w, t2_from: { w: 1 }, ...g4 },
        { r: 3, m: 5, t1: g3.w, t2: g4.w, t1_from: { w: 3 }, t2_from: { w: 4 }, p: 1, ...g5 }, { r: 3, m: 6, t1: g3.l, t2: g4.l, t1_from: { l: 3 }, t2_from: { l: 4 }, p: 3, ...g6 }];
      const t1 = game(15, b9, b12, 11), t2 = game(15, b10, b11, 12), t3 = game(16, t1.l, t2.l, 11), t4 = game(16, t1.w, t2.w, 12);
      const lb = [{ r: 1, m: 1, t1: b9, t2: b12, ...t1 }, { r: 1, m: 2, t1: b10, t2: b11, ...t2 },
        { r: 2, m: 3, t1: t1.l, t2: t2.l, t1_from: { l: 1 }, t2_from: { l: 2 }, p: 1, ...t3 }, { r: 2, m: 4, t1: t1.w, t2: t2.w, t1_from: { w: 1 }, t2_from: { w: 2 }, p: 3, ...t4 }];
      for (const r of pRosters) {
        const moves = Math.round(6 + rnd() * 34), spent = rnd() < 0.2 ? 100 : Math.round(rnd() * 95);
        r.settings = { fpts: Math.round(st[r.roster_id].pf), ppts: Math.round(st[r.roster_id].pf * (1.07 + rnd() * 0.16)), total_moves: moves, waiver_budget_used: spent };
      }
      past["sample" + yr] = { league: { league_id: "sample" + yr, previous_league_id: prev, status: "complete", name: "Sample league", season: yr,
        roster_positions: slots, settings: { playoff_week_start: 15, playoff_teams: 6, type: 0, waiver_budget: 100 }, scoring_settings: league.scoring_settings },
        users: pUsers, rosters: pRosters, matchups: pm, wb, lb };
    }
    // NFL schedule (home = first team of each pair) with this week's games tomorrow, and a fake weather
    // service: a few outdoor stadiums get notable weather so Start or Sit has something to show
    const dayMs = 864e5, today = new Date(); today.setUTCHours(12, 0, 0, 0);
    const nflSchedule = [];
    for (let w = 1; w <= 18; w++) {
      const order = NFL.slice(w % 32).concat(NFL.slice(0, w % 32));
      const date = new Date(today.getTime() + (1 + (w - cw) * 7) * dayMs).toISOString().slice(0, 10);
      for (let i = 0; i < order.length; i += 2) if (bye[order[i]] !== w && bye[order[i + 1]] !== w) nflSchedule.push({ week: w, home: order[i], away: order[i + 1], date, status: w < cw ? "complete" : "pre_game" });
    }
    // profiles: [wind km/h, gust km/h, rain mm/h, snow mm/h, °C] -> very windy + snow, windy, cold + light snow, heavy rain, breezy rain
    const PROFILES = [[38, 55, 0.2, 9, -6], [36, 48, 0, 0, 2], [20, 28, 0, 3, -11], [14, 22, 3.5, 0, 9], [30, 40, 1.2, 0, 4]];
    const WX_SAMPLE = {};
    nflSchedule.filter((g) => g.week === cw && STADIUMS[g.home] && STADIUMS[g.home][3] === "open").slice(0, PROFILES.length).forEach((g, i) => { WX_SAMPLE[g.home] = PROFILES[i]; });
    ["BUF", "CHI", "GB", "CLE", "PIT", "KC", "NE", "DEN"].forEach((t, i) => { if (!WX_SAMPLE[t]) WX_SAMPLE[t] = PROFILES[i % PROFILES.length]; });
    const sampleGrid = (lat, lon) => {
      const here = Object.keys(STADIUMS).filter((t) => Math.abs(STADIUMS[t][1] - lat) < 1e-3 && Math.abs(STADIUMS[t][2] - lon) < 1e-3);
      const team = here.find((t) => WX_SAMPLE[t]) || here[0];                  // shared stadiums (MetLife, SoFi)
      const [wk, gu, rain, snow, tc] = WX_SAMPLE[team] || [10, 16, 0, 0, 12];   // km/h, km/h, mm/h, mm/h, °C
      const start = Math.floor(Date.now() / 3600e3) * 3600e3 - dayMs, vals = (v) => ({ values: Array.from({ length: 24 * 10 }, (_, i) => ({ validTime: new Date(start + i * 3600e3).toISOString().replace(".000Z", "+00:00") + "/PT1H", value: v })) });
      return { properties: { windSpeed: { uom: "wmoUnit:km_h-1", ...vals(wk) }, windGust: { uom: "wmoUnit:km_h-1", ...vals(gu) }, temperature: { uom: "wmoUnit:degC", ...vals(tc) },
        quantitativePrecipitation: { uom: "wmoUnit:mm", ...vals(rain) }, snowfallAmount: { uom: "wmoUnit:mm", ...vals(snow) } } };
    };
    return {
      fetchJson: async (url) => {
        let m;
        if ((m = /api\.weather\.gov\/points\/([-\d.]+),([-\d.]+)/.exec(url))) return { properties: { forecastGridData: `https://api.weather.gov/gridpoints/SAMPLE/${m[1]},${m[2]}` } };
        if ((m = /api\.weather\.gov\/gridpoints\/SAMPLE\/([-\d.]+),([-\d.]+)/.exec(url))) return sampleGrid(+m[1], +m[2]);
        if (/\/schedule\/nfl\/regular\/2026/.test(url)) return nflSchedule;
        if ((m = /site\.api\.espn\.com\/.*[?&]week=(\d+)/.exec(url))) {
          const w = +m[1], slots = ["18:00", "18:00", "18:00", "18:00", "18:00", "18:00", "21:05", "21:25", "21:25", "21:25"];
          return { events: nflSchedule.filter((g) => g.week === w).map((g, i) => {
            const day = new Date(g.date + "T00:00:00Z"), late = i >= slots.length;
            const iso = late ? new Date(day.getTime() + 864e5).toISOString().slice(0, 10) + "T01:20Z" : `${g.date}T${slots[i]}Z`;
            return { date: iso, competitions: [{ neutralSite: false, venue: { fullName: (STADIUMS[g.home] || [""])[0], address: { country: "USA" }, indoor: (STADIUMS[g.home] || [])[3] === "dome" },
              competitors: [{ homeAway: "home", team: { abbreviation: g.home === "WAS" ? "WSH" : g.home } }, { homeAway: "away", team: { abbreviation: g.away === "WAS" ? "WSH" : g.away } }] }] };
          }) };
        }
        if ((m = /\/league\/(sample20\d\d)(\/.*)?$/.exec(url))) {
          const P = past[m[1]], rest = m[2] || "";
          if (!P) return null;
          if (!rest) return P.league;
          if (rest === "/users") return P.users;
          if (rest === "/rosters") return P.rosters;
          if ((m = /^\/matchups\/(\d+)$/.exec(rest))) return P.matchups[+m[1]] || [];
          if (rest === "/winners_bracket") return P.wb;
          if (rest === "/losers_bracket") return P.lb;
          return [];
        }
        if (/\/state\/nfl$/.test(url)) return { season: "2026", season_type: "regular", week: cw };
        if (/_bracket$/.test(url)) return [];                  // current season: no playoffs yet
        if (/\/rosters$/.test(url)) return rosters;
        if (/\/users$/.test(url)) return users;
        if ((m = /\/matchups\/(\d+)$/.exec(url))) return matchups[+m[1]] || [];
        if (/\/players\/nfl$/.test(url)) return db;
        if (/\/traded_picks$/.test(url)) return [
          { season: "2027", round: 1, roster_id: 3, previous_owner_id: 3, owner_id: 1 },
          { season: "2027", round: 2, roster_id: 1, previous_owner_id: 1, owner_id: 5 },
          { season: "2028", round: 1, roster_id: 12, previous_owner_id: 12, owner_id: 2 } ];
        if (/\/drafts$/.test(url)) return [{ season: "2026", status: "complete", settings: { rounds: 4 } }];
        if ((m = /\/projections\/nfl\/2026\/(\d+)/.exec(url))) return projRows(+m[1]);
        if (/\/stats\/nfl\/2025\?/.test(url)) return plist.filter((p) => p.position !== "K" && p.position !== "DEF").map((p) => {   // last season's totals
          const gp = 10 + (p.player_id.charCodeAt(p.player_id.length - 1) % 8), ageAdj = p.age > 29 ? 1.1 : p.age < 24 ? 0.8 : 1;
          return { player_id: p.player_id, stats: { gp, pts_ppr: Math.round(p._mu * ageAdj * gp * 10) / 10 } };
        });
        if ((m = /\/stats\/nfl\/2026\/(\d+)/.exec(url))) return statsRows(+m[1]);
        if (/\/v1\/league\/[^/]+$/.test(url)) return league;
        throw new Error("sample: unknown url " + url);
      },
    };
  }

  const api = { API, POSITIONS, weeklyDefaultProj, opponentPicker, SOS_POS, dynastyRankings, ensureDynastyInputs, defenseRatings, scheduleStrength, sosRanges, loadDefenseData, sosColor, restOfSeasonRankings, SLOT_ACCEPTS, TIERS, liveNet, makeSampleNet, loadLeague, computeValues, bestLineup,
    lineupStrength, rosterValue, powerRankings, analyzeTrade, earlyFinalWeek, nflWeekFinal, settleCurrentWeek, outCarries, playoffSim, weekModel, settleToFinishedWeek, recordWithWeek, loadWeekRows, weekPoints, weeklyRankings, kickerRankings, kickerPlayoffRankings, longKickBonus, kickerProfile, describeKicking, kickerPoints, loadLeagueHistory, analyzeSeasons, startSitOdds, STADIUMS, WX, INTERNATIONAL, weatherPenalty, loadSchedule, gameWeather, gameHours, awayFromHome, weekWeather, teamWeather, addKickoffs, gameLocked, computeDynasty, loadSeasonTotals, ageFactor, powerHistory, powerFinal, regularSeasonDone, powerScores, allPlayThrough, standingsThrough, evaluateTrade, tradeBalance, tradeSuggestions, projPoints, tierFor, zscores,
    settings: { OUT_CARRY, BLEND_2027, ROS_OUT_CREDITS, BENCH_CREDIT, BENCH_COUNT, DONE_WEIGHT, FULL_GAMES, BYE_CREDIT, WAIVER_RANK, STAR_POWER, STREAM_DISCOUNT, ROSTER_WEEKS, QUESTIONABLE, DOUBTFUL, WEEKLY_PROJ, RECENT_GAMES } };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.SleeperCore = api;
})(typeof self !== "undefined" ? self : this);
