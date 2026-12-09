import { supabase } from "./client";
import { generateAmericanoRound } from "../scheduling/americano";
import { generateMexicanoRound } from "../scheduling/mexicano";
import { generateTeamSparringRound, TeamRoster } from "../scheduling/teamSparring";
import {
  generateFixedPartnerRound,
  generateFixedPartnerRankedRound,
  Pair,
  PairFairnessState,
  PairHistory,
  buildPairByPlayerId,
  emptyPairHistory,
  recordPairMatchup,
} from "../scheduling/fixedPartner";
import { generateMixAmericanoRound, Gender } from "../scheduling/mixAmericano";
import { generateMixMexicanoRound } from "../scheduling/mixMexicano";
import { generateInitialRounds, isFullyPreGeneratedFormat, ScheduleFormat } from "../scheduling/initialSchedule";
import { SchedulePrior, priorFromRounds } from "../scheduling/balance";
import {
  emptyHistory,
  recordRoundInHistory,
  mulberry32,
  pairKey,
  MatchHistory,
  PlayerFairnessState,
  PlayerId,
  RoundResult,
} from "../scheduling/types";
import { computeStandings, CompletedMatchResult, RankingBasis } from "../scoring/standings";
import { scoreRangeForFormat, ScoringFormat } from "../scoring/formats";
import {
  getLocalSession,
  saveLocalSession,
  localUuid,
  noteDiscardedRound,
  LocalSession,
  swapLocalRoundPlayers,
  localSessionIdForRound,
} from "../offline/localSession";
import { replicateSession } from "../offline/localSessionSync";

export interface GenerateNextRoundResult {
  roundId: string;
  sequence: number;
}

/**
 * Generates + persists the next round for a live session (correction #6:
 * "Next Round button" — this is what it calls). Wired for every format
 * CreateSessionPage's FORMAT_OPTIONS enables: Mexicano and Mix Mexicano call
 * this for every round (their pairing depends on live standings); Americano,
 * Team Sparring, Fixed Partner, and Mix Americano only fall back to it for
 * an "Add Another Round" past their upfront-generated schedule.
 *
 * Guardrails: refuses to run unless every match in the current round is
 * Final (the Host Live page also disables the button until then, this is
 * the server-side backstop), and refuses to persist a round with zero
 * playable courts rather than silently saving an empty one.
 */
export interface GenerateNextRoundOptions {
  /**
   * Draw from THIS graph instead of the one stored on the phone. The co-host
   * screen passes a graph built from get_scorer_session, so a co-host's next
   * round comes out of exactly the same code — same fairness, same ladder,
   * same seed — as the host's would have.
   */
  graph?: LocalSession;
  /** Add the round to `graph` but save nothing; the caller sends it on. */
  dryRun?: boolean;
  /**
   * Draw ROUND 1 again (Refresh / Randomize on round 1, Nov 2026). Only from
   * regenerateCurrentRound, after it has removed the old round 1: with no
   * rounds left, the draw is a first round — nobody has a standing, nobody has
   * played — from whoever is active NOW. That is the whole point: a player
   * marked "not here yet" before the first ball is left out, and someone who
   * joined by code is put in.
   */
  firstRound?: boolean;
}

export async function generateNextRound(
  sessionId: string,
  seedOverride?: number,
  forceRandom = false,
  opts: GenerateNextRoundOptions = {},
): Promise<GenerateNextRoundResult> {
  // A session started with no signal. Everything this function does after the
  // fetches — choosing who plays, who rests, and against whom — is already
  // pure computation on the device; only the rows come from somewhere else.
  //
  // This matters most for Mexicano and rank-based Fixed Partner, which draw
  // each round FROM THE CURRENT STANDINGS rather than laying the whole
  // schedule out at the start. Americano and round-robin already have every
  // round in the local graph and never reach this function offline.
  //
  // There is a tempting shortcut — pre-generate the whole schedule for
  // offline sessions whatever the format — and it is wrong. A Mexicano whose
  // draw doesn't respond to standings is an Americano wearing its name, and
  // the difference would show up over the night with nobody able to say why.
  const local = opts.graph ?? getLocalSession(sessionId);
  const useLocal = Boolean(local);

  let session: { id: string; format: string; scoring_format: string; ranking_basis: string; scheduling_seed: number; status: string; fixed_partner_style: string | null } | null = null;
  if (useLocal && local) {
    session = local.session;
  } else {
    const { data, error: sessionError } = await supabase
      .from("sessions")
      .select("id, format, scoring_format, ranking_basis, scheduling_seed, status, fixed_partner_style")
      .eq("id", sessionId)
      .single();
    if (sessionError) throw sessionError;
    session = data;
  }
  if (!session) throw new Error("Session not found.");

  // "fixed_partner" is kept here only for backward compatibility with any
  // session created before the rework (it used to be its own format value);
  // every session created since locks partners via fixed_partner_style on
  // top of a normal format instead — see 0004_fixed_partner_style.sql.
  const knownFormats = ["americano", "mexicano", "team_sparring", "fixed_partner", "mix_americano", "mix_mexicano", "side_americano"];
  if (!knownFormats.includes(session.format)) {
    throw new Error("Next round generation for this format isn't built yet.");
  }
  const isFixedPartner = session.fixed_partner_style !== null;
  const needsPairs = isFixedPartner || session.format === "fixed_partner";

  // courts/players/rounds/pairs are all independent of each other (none
  // needs another's result) — one parallel batch instead of four sequential
  // round trips. This whole function fires every time "Next Round" is
  // tapped, so its round-trip count matters a lot for perceived lag. Pairs
  // is wrapped in a small async helper with an explicit return type so TS
  // checks it against that annotation directly, rather than reconciling two
  // differently-shaped inline expressions (a real query vs. a literal empty
  // fallback) inside the same Promise.all slot.
  async function fetchPairs(): Promise<{ data: { id: string; player_a_id: string; player_b_id: string }[]; error: unknown }> {
    if (!needsPairs) return { data: [], error: null };
    const { data, error } = await supabase.from("pairs").select("id, player_a_id, player_b_id").eq("session_id", sessionId);
    return { data: data ?? [], error };
  }

  let availableCourts: { id: string; ordinal: number; available: boolean }[] = [];
  let playerRows: { id: string; status: string; team_side: string | null; gender: string; preferred_side: string | null }[] = [];
  let allPlayerIds: { id: string; status: string }[] = [];
  let roundRows: { id: string; sequence: number; status: string }[] = [];
  let pairRows: { id: string; player_a_id: string; player_b_id: string }[] = [];

  if (useLocal && local) {
    availableCourts = local.courts.filter((c) => c.available).sort((a, b) => a.ordinal - b.ordinal);
    // The same ordering the query specifies, and for the same reason: the
    // seeded RNG consumes this list positionally, so an unstable order would
    // make "Refresh" draw differently on the same seed.
    playerRows = local.players
      .filter((p) => p.status === "active")
      .slice()
      .sort((a, b) => a.joined_at.localeCompare(b.joined_at) || a.id.localeCompare(b.id));
    // The FULL roster, leavers included. playerRows is who may be DRAWN;
    // this is who is RANKED, and they are not the same set — see the note on
    // rosterForStandings below.
    allPlayerIds = local.players.map((p) => ({ id: p.id, status: p.status }));
    roundRows = local.rounds.slice().sort((a, b) => a.sequence - b.sequence);
    pairRows = needsPairs ? local.pairs : [];
  } else {
    const [courtsResult, playersResult, roundsResult, pairsResult] = await Promise.all([
      supabase.from("courts").select("id, ordinal, available").eq("session_id", sessionId).eq("available", true).order("ordinal", { ascending: true }),
      // Ordered so activePlayerIds has a STABLE order — the seeded RNG consumes
      // it positionally, so an unordered fetch could make "Refresh" (same seed)
      // draw differently just because DB row order shifted after an edit.
      // NOT filtered to active: the draw pool is active-only (filtered below),
      // but the RANKING needs leavers who played — see rosterForStandings.
      supabase.from("players").select("id, status, team_side, gender, preferred_side").eq("session_id", sessionId).order("joined_at", { ascending: true }).order("id", { ascending: true }),
      supabase.from("rounds").select("id, sequence, status").eq("session_id", sessionId).order("sequence", { ascending: true }),
      fetchPairs(),
    ]);
    if (courtsResult.error) throw courtsResult.error;
    if (playersResult.error) throw playersResult.error;
    if (roundsResult.error) throw roundsResult.error;
    if (pairsResult.error) throw pairsResult.error;
    availableCourts = courtsResult.data ?? [];
    const everyone = playersResult.data ?? [];
    allPlayerIds = everyone.map((p) => ({ id: p.id, status: p.status }));
    playerRows = everyone.filter((p) => p.status === "active");
    roundRows = roundsResult.data ?? [];
    pairRows = pairsResult.data ?? [];
  }
  const activePlayerIds: PlayerId[] = playerRows.map((p) => p.id);
  // Team Sparring only — the roster split needed to keep every match a
  // Team A pair vs a Team B pair, same as the upfront schedule generation.
  const teamRoster: TeamRoster = {
    teamA: playerRows.filter((p) => p.team_side === "A").map((p) => p.id),
    teamB: playerRows.filter((p) => p.team_side === "B").map((p) => p.id),
  };
  // Mix Americano / Mix Mexicano only — every other format ignores this.
  const genderById = new Map<PlayerId, Gender>(playerRows.map((p) => [p.id, p.gender as Gender]));
  // Fixed-Position Americano only — the L/R court side, keyed as a two-valued
  // attribute so it can reuse the Mix Americano engine (left→"M", right→"F").
  // preferred_side may be stored as "L"/"R" (code-joiners) or "left"/"right"
  // (host-added via the wizard), so we normalise on the first letter.
  const sideKeyById = new Map<PlayerId, Gender>(
    playerRows.map((p) => {
      const raw = ((p as { preferred_side?: string | null }).preferred_side ?? "").toString().trim().toLowerCase();
      return [p.id, (raw.startsWith("l") ? "M" : "F") as Gender];
    }),
  );

  // Fixed Partner only — pairs are formed once at session creation and
  // never re-formed here; pairId is the REAL pairs.id (not the tempId-space
  // key sessionActions.ts uses before persistence).
  const pairs: Pair[] = pairRows.map((p) => ({ pairId: p.id, playerA: p.player_a_id, playerB: p.player_b_id }));
  // Who may be DRAWN: pairs with both players still in. `pairs` (everyone)
  // still reads the history and the standings — a pair that went home keeps
  // its games and points. Before Dec 2026 the draw got `pairs` too, so in a
  // Fixed Partner session a player marked as left (or not here yet) was put
  // straight back on court by Next Round, Refresh and Randomize.
  const activeIdSet = new Set(activePlayerIds);
  const drawPairs: Pair[] = pairs.filter((p) => activeIdSet.has(p.playerA) && activeIdSet.has(p.playerB));

  const rounds = roundRows;
  const firstRoundRedraw = rounds.length === 0 && opts.firstRound === true;
  if (rounds.length === 0 && !firstRoundRedraw) throw new Error("This session has no rounds yet.");

  // For a round-1 redraw there is no previous round: a stand-in with sequence
  // 0, so the new round is 1 and every per-round lookup below finds nothing.
  const latestRound = rounds[rounds.length - 1] ?? { id: "", sequence: 0, status: "scored" };
  const roundIds = rounds.map((r) => r.id);

  // matches and rests both only depend on roundIds (not on each other) —
  // fetch together.
  let matches: { id: string; round_id: string; court_id: string; score_a: number | null; score_b: number | null; outcome: string | null; status: string; pair_a_id: string | null; pair_b_id: string | null }[] = [];
  let allRests: { round_id: string; player_id: string }[] = [];
  // side is narrowed here: the column has a CHECK constraint and the local
  // store is built from the same union, so both sources satisfy it.
  let participants: { match_id: string; player_id: string; side: "A" | "B" }[] = [];

  if (useLocal && local) {
    const ids = new Set(roundIds);
    matches = local.matches.filter((m) => ids.has(m.round_id));
    allRests = local.rests.filter((r) => ids.has(r.round_id));
    const mids = new Set(matches.map((m) => m.id));
    participants = local.participants.filter((mp) => mids.has(mp.match_id));
  } else if (roundIds.length > 0) {
    const [matchesResult, restsResult] = await Promise.all([
      supabase.from("matches").select("id, round_id, court_id, score_a, score_b, outcome, status, pair_a_id, pair_b_id").in("round_id", roundIds),
      supabase.from("round_rests").select("round_id, player_id").in("round_id", roundIds),
    ]);
    if (matchesResult.error) throw matchesResult.error;
    if (restsResult.error) throw restsResult.error;
    matches = matchesResult.data ?? [];
    allRests = restsResult.data ?? [];

    const allMatchIds = matches.map((m) => m.id);
    const { data: allParticipants, error: participantsError } =
      allMatchIds.length > 0
        ? await supabase.from("match_participants").select("match_id, player_id, side").in("match_id", allMatchIds)
        : { data: [], error: null };
    if (participantsError) throw participantsError;
    participants = (allParticipants ?? []) as typeof participants;
  }

  const latestMatches = matches.filter((m) => m.round_id === latestRound.id);
  if (!firstRoundRedraw && (latestMatches.length === 0 || latestMatches.some((m) => m.status !== "final"))) {
    throw new Error("Finish scoring every match in this round before generating the next one.");
  }


  // --- Fairness stats: matchesPlayed = every match a player has been
  // assigned to across every past round (assignment counts, same definition
  // the scheduling engine itself uses — not "matches scored"). ---
  const matchesPlayedById = new Map<PlayerId, number>();
  for (const p of participants) {
    matchesPlayedById.set(p.player_id, (matchesPlayedById.get(p.player_id) ?? 0) + 1);
  }
  const restedLastRoundSet = new Set(
    (allRests ?? []).filter((r) => r.round_id === latestRound.id).map((r) => r.player_id),
  );

  // Per-round participation, oldest→newest, so we can measure (a) each player's
  // consecutive-play streak (for the soft rest cap) and (b) how many rounds a
  // player has missed (for easing mid-session joiners into the rotation).
  const roundIdByMatchId = new Map<string, string>(matches.map((m) => [m.id, m.round_id]));
  const playedByRound = new Map<string, Set<PlayerId>>();
  for (const p of participants) {
    const rid = roundIdByMatchId.get(p.match_id);
    if (!rid) continue;
    const set = playedByRound.get(rid) ?? new Set<PlayerId>();
    set.add(p.player_id);
    playedByRound.set(rid, set);
  }
  const restedByRound = new Map<string, Set<PlayerId>>();
  for (const r of allRests ?? []) {
    const set = restedByRound.get(r.round_id) ?? new Set<PlayerId>();
    set.add(r.player_id);
    restedByRound.set(r.round_id, set);
  }
  const orderedRoundIds = rounds.map((r) => r.id); // ascending by sequence (query order)

  // Field play rate so far = (total on-court slots) / (total eligible-player
  // rounds). Used to estimate how many games a joiner would plausibly have
  // played had they been present, so they enter mid-pack instead of being the
  // lone lowest (which is what made a late joiner play every round to catch up).
  let totalPlaySlots = 0;
  let totalRosterRounds = 0;
  for (const rid of orderedRoundIds) {
    const played = playedByRound.get(rid)?.size ?? 0;
    const rested = restedByRound.get(rid)?.size ?? 0;
    totalPlaySlots += played;
    totalRosterRounds += played + rested;
  }
  const playRate = totalRosterRounds > 0 ? totalPlaySlots / totalRosterRounds : 1;

  const statsById = new Map<PlayerId, PlayerFairnessState>();
  for (const id of activePlayerIds) {
    // Consecutive games since last rest: count trailing rounds (newest first)
    // the player was on court, stopping at the first round they rested OR
    // weren't in the session for.
    let consecutivePlayed = 0;
    for (let i = orderedRoundIds.length - 1; i >= 0; i--) {
      if (playedByRound.get(orderedRoundIds[i])?.has(id)) consecutivePlayed++;
      else break;
    }
    // Rounds this player was eligible for (played or rested); the rest were
    // before they joined. Estimate the games they'd have played in those missed
    // rounds at the field rate, and seed it as effective matchesPlayed so the
    // rest-equalizer treats them like a peer, not a zero.
    let roundsPresent = 0;
    for (const rid of orderedRoundIds) {
      if (playedByRound.get(rid)?.has(id) || restedByRound.get(rid)?.has(id)) roundsPresent++;
    }
    const missedRounds = Math.max(0, orderedRoundIds.length - roundsPresent);
    const joinOffset = Math.round(missedRounds * playRate);
    statsById.set(id, {
      playerId: id,
      matchesPlayed: (matchesPlayedById.get(id) ?? 0) + joinOffset,
      restedLastRound: restedLastRoundSet.has(id),
      consecutivePlayed,
    });
  }

  // --- Match history (partner/opponent repeats) across every past round —
  // Americano's local search uses this; Mexicano ignores it but it's cheap
  // to build once for both. ---
  const participantsByMatch = new Map<string, { player_id: string; side: "A" | "B" }[]>();
  for (const p of participants) {
    const list = participantsByMatch.get(p.match_id) ?? [];
    list.push({ player_id: p.player_id, side: p.side });
    participantsByMatch.set(p.match_id, list);
  }
  const matchesByRound = new Map<string, typeof matches>();
  for (const m of matches) {
    const list = matchesByRound.get(m.round_id) ?? [];
    list.push(m);
    matchesByRound.set(m.round_id, list);
  }
  const history: MatchHistory = emptyHistory();
  for (const round of rounds) {
    const roundMatches = matchesByRound.get(round.id) ?? [];
    const roundResult: RoundResult = {
      courtsUsed: roundMatches.length,
      restingIds: [],
      explanation: "",
      matches: roundMatches.map((m, i) => {
        const parts = participantsByMatch.get(m.id) ?? [];
        const teamA = parts.filter((p) => p.side === "A").map((p) => p.player_id);
        const teamB = parts.filter((p) => p.side === "B").map((p) => p.player_id);
        return {
          courtIndex: i,
          teamA: [teamA[0], teamA[1]] as [string, string],
          teamB: [teamB[0], teamB[1]] as [string, string],
        };
      }),
    };
    recordRoundInHistory(history, roundResult);
  }

  // --- Fixed Partner only: pair-level fairness/history, derived straight
  // from matches.pair_a_id/pair_b_id (no round_rests-style table needed —
  // a resting pair simply has no match row that round, so "did this pair
  // play in the latest round" is enough to know restedLastRound). ---
  const pairHistory: PairHistory = emptyPairHistory();
  const pairStatsById = new Map<string, PairFairnessState>();
  if (needsPairs) {
    const matchesPlayedByPairId = new Map<string, number>();
    const pairIdsInLatestRound = new Set<string>();
    // Which two pairs a match was between: the match row's own pair ids, or,
    // when those are empty (every pre-drawn round on a host phone before the
    // Nov 2026 fix), the pairs of the players who were actually on court.
    const pairOfPlayer = buildPairByPlayerId(pairs);
    for (const m of matches) {
      const parts = participantsByMatch.get(m.id) ?? [];
      const pairA = m.pair_a_id ?? pairOfPlayer.get(parts.find((x) => x.side === "A")?.player_id ?? "") ?? null;
      const pairB = m.pair_b_id ?? pairOfPlayer.get(parts.find((x) => x.side === "B")?.player_id ?? "") ?? null;
      if (pairA) matchesPlayedByPairId.set(pairA, (matchesPlayedByPairId.get(pairA) ?? 0) + 1);
      if (pairB) matchesPlayedByPairId.set(pairB, (matchesPlayedByPairId.get(pairB) ?? 0) + 1);
      if (m.round_id === latestRound.id) {
        if (pairA) pairIdsInLatestRound.add(pairA);
        if (pairB) pairIdsInLatestRound.add(pairB);
      }
      if (pairA && pairB) recordPairMatchup(pairHistory, pairA, pairB);
    }
    for (const p of pairs) {
      pairStatsById.set(p.pairId, {
        pairId: p.pairId,
        matchesPlayed: matchesPlayedByPairId.get(p.pairId) ?? 0,
        restedLastRound: !pairIdsInLatestRound.has(p.pairId),
      });
    }
  }

  // --- Standings (Mexicano pairing only) — same computeStandings the
  // Standings tab will use, so pairing decisions and displayed rank can
  // never drift apart. ---
  const finalMatches: CompletedMatchResult[] = matches
    .filter((m) => m.status === "final" && m.outcome && m.outcome !== "cancelled")
    .map((m) => {
      const parts = participantsByMatch.get(m.id) ?? [];
      return {
        matchId: m.id,
        sideA: parts.filter((p) => p.side === "A").map((p) => p.player_id),
        sideB: parts.filter((p) => p.side === "B").map((p) => p.player_id),
        scoreA: m.score_a ?? 0,
        scoreB: m.score_b ?? 0,
        outcome: m.outcome as "win_a" | "win_b" | "draw",
      };
    });
  // Seed pairing from the SAME standings the table shows — same basis, same
  // rest compensation, same tiebreaks — so the courts and the table can never
  // disagree. Compensation folds in so a rester or late joiner isn't wrongly
  // at the bottom.
  //
  // REGRESSION FIXED (was 721a77c, 26 Jul 2026). That commit hardcoded
  // "points_first" here while fixing compensation, on the stated grounds that
  // the wins/points choice "only affects the display, not the draw". It is not
  // a display setting: it is ranking_basis, chosen at session creation ("Wins
  // first" / "Points first"), and it drives the official rank badge. So a
  // wins-first session seeded its courts off a points ladder, and the host
  // watched a 5-win player sent to court 2 below a 2-win player — with the
  // table on screen saying the opposite.
  //
  // The worry that motivated the hardcode — wins "collapsing" into ties in a
  // low-win format — is already handled by the chain in computeStandings: a
  // wins-first ladder breaks ties on fewer losses, then points, then
  // head-to-head. It does not collapse.
  const restComp = Math.floor(scoreRangeForFormat(session.scoring_format as ScoringFormat).max / 2);

  // ── Rank the same field the Standings tab ranks ───────────────────────
  //
  // This used to pass activePlayerIds — players whose status is 'active' —
  // while the table ranks active players PLUS anyone who left after playing
  // (standingsQueries.ts: `p.status !== "left" || everPlayed.has(p.id)`).
  //
  // WHAT THIS DOES AND DOES NOT FIX — measured, not assumed.
  //
  // restCompensation is (maxMatches - yours) x floor(target/2), and maxMatches
  // is taken over whatever set you hand in. Dropping a leaver who had played
  // the most games lowers maxMatches, so every remaining player's total
  // changes — but by the SAME constant, so the ORDER among active players is
  // unchanged. Checked directly: cat > ana > bob either way, totals different,
  // order identical.
  //
  // So this does NOT explain a low-placed player appearing on court 1. It is
  // here because the draw and the Standings tab should rank the same field and
  // report the same totals; two ladders that agree by accident are one bad
  // afternoon from disagreeing on purpose.
  //
  // The court-1 symptom reported on 12 Sep had a different cause: replication
  // had been dead since a Randomize (migration 0064), so the local match set
  // was missing scored games, every affected player computed to 0/0/0, and the
  // sort fell through every tiebreak to the final one — lexicographic subject
  // id. Court 1 went to whoever's uuid sorted first. Fixing the sync fixed the
  // input; this only keeps the two ladders honest with each other.
  //
  // The draw pool is still active-only — a player who left is ranked, never
  // drawn. generateMexicanoRound only reads rankValue for players it is
  // actually placing, so carrying leavers in the ladder is free.
  const everPlayed = new Set(participants.map((pt) => pt.player_id));
  const rosterForStandings = allPlayerIds
    .filter((p) => p.status !== "left" || everPlayed.has(p.id))
    .map((p) => p.id);

  // KNOWN REMAINING DIVERGENCE: the table also applies manual point
  // adjustments and this passes []. Adjustments are not in the local session
  // graph, so reading them here would put a network call in the "Next Round"
  // path and break the draw offline — which is the thing local-first exists to
  // prevent. A host who has adjusted points will still see the draw seed off
  // the unadjusted ladder. Fix by carrying adjustments in the local graph, not
  // by fetching them here.
  const standingsRows = computeStandings(
    rosterForStandings,
    finalMatches,
    [],
    session.ranking_basis as RankingBasis,
    restComp,
  );
  const rankValueById = new Map<PlayerId, number>(
    standingsRows.map((r, i) => [r.subjectId, standingsRows.length - i]), // higher = better; unique, so no tie churn
  );

  const newSequence = latestRound.sequence + 1;
  // Normal path: a deterministic seed so a given session/round always draws
  // the same way. seedOverride is used by "Randomize" (regenerateCurrentRound)
  // to force a fresh, different-but-still-fair arrangement of the same round.
  const roundSeed = seedOverride ?? session.scheduling_seed + newSequence;
  const rng = mulberry32(roundSeed);

  const standingsLookup = { rankValue: (id: PlayerId) => rankValueById.get(id) ?? 0 };
  // Fixed Partner rank-based only — a pair's rank is just either partner's
  // own individual rankValue, since fixed partners always share identical
  // stats (they never play apart, so match_participants credits them
  // identically every round). No separate pair-standings computation needed.
  const pairByIdForRanking = new Map(pairs.map((p) => [p.pairId, p.playerA]));
  const pairStandingsLookup = { rankValue: (pairId: string) => rankValueById.get(pairByIdForRanking.get(pairId) ?? "") ?? 0 };

  const result: RoundResult =
    // Locked-partner sessions branch on fixed_partner_style FIRST — it's a
    // modifier on top of whichever format was picked, not a format of its
    // own, so it takes priority over the normal per-format dispatch below.
    session.fixed_partner_style === "round_robin"
      ? generateFixedPartnerRound({
          pairs: drawPairs,
          statsById: pairStatsById,
          courtsAvailable: availableCourts.length,
          history: pairHistory,
          rng,
        })
      : session.fixed_partner_style === "rank_based"
        ? generateFixedPartnerRankedRound({
            pairs: drawPairs,
            statsById: pairStatsById,
            courtsAvailable: availableCourts.length,
            standings: pairStandingsLookup,
            // Round 1 normally comes from CreateSessionPage's preview; the one
            // exception is a round-1 Refresh / Randomize.
            isFirstRound: firstRoundRedraw,
            rng,
          })
        : // Legacy 'fixed_partner' format rows from before the rework — treat
          // as round-robin, matching the original (only) behavior that format ever had.
          session.format === "fixed_partner"
          ? generateFixedPartnerRound({
              pairs: drawPairs,
              statsById: pairStatsById,
              courtsAvailable: availableCourts.length,
              history: pairHistory,
              rng,
            })
          : session.format === "americano"
            ? generateAmericanoRound({ activePlayerIds, statsById, courtsAvailable: availableCourts.length, history, rng })
            : session.format === "team_sparring"
              ? generateTeamSparringRound({
                  roster: teamRoster,
                  statsById,
                  courtsAvailable: availableCourts.length,
                  history,
                  rng,
                })
              : session.format === "mix_americano"
                ? generateMixAmericanoRound({
                    activePlayerIds,
                    genderById,
                    statsById,
                    courtsAvailable: availableCourts.length,
                    history,
                    rng,
                  })
                : session.format === "side_americano"
                  ? generateMixAmericanoRound({
                      activePlayerIds,
                      genderById: sideKeyById,
                      statsById,
                      courtsAvailable: availableCourts.length,
                      history,
                      rng,
                    })
                : session.format === "mix_mexicano"
                  ? // "Randomize" ignores the standings ladder entirely — it draws a
                    // fresh, fully random round (the gender-mixed random engine),
                    // instead of the usual rank-based Mexicano pairing.
                    forceRandom
                    ? generateMixAmericanoRound({
                        activePlayerIds,
                        genderById,
                        statsById,
                        courtsAvailable: availableCourts.length,
                        history,
                        rng,
                      })
                    : generateMixMexicanoRound({
                        activePlayerIds,
                        genderById,
                        statsById,
                        courtsAvailable: availableCourts.length,
                        standings: standingsLookup,
                        isFirstRound: firstRoundRedraw,
                        history,
                        rng,
                      })
                  : session.format === "mexicano" && forceRandom
                    ? // Randomize a plain Mexicano round with the standings-blind
                      // Americano engine — one clean random draw, no rank tiers.
                      generateAmericanoRound({ activePlayerIds, statsById, courtsAvailable: availableCourts.length, history, rng })
                    : generateMexicanoRound({
                      activePlayerIds,
                      statsById,
                      courtsAvailable: availableCourts.length,
                      standings: standingsLookup,
                      isFirstRound: firstRoundRedraw,
                      history,
                      rng,
                    });

  if (result.courtsUsed === 0) {
    throw new Error(result.explanation);
  }

  // ── Local-only session: write into the on-device graph ─────────────────
  //
  // Same computation above, same shape below — only the destination differs.
  // The ids are generated here exactly as they were at session start, which
  // is what lets 0060 accept the whole graph verbatim later: every reference
  // inside it already resolves, so the server does no remapping at all.
  if (useLocal && local) {
    const newRoundId = localUuid();
    const now = new Date().toISOString();
    const pairByPlayerIdLocal = needsPairs ? buildPairByPlayerId(pairs) : new Map<string, string>();

    const prior = local.rounds.find((r) => r.id === latestRound.id);
    if (prior) prior.status = "scored";

    local.rounds.push({
      id: newRoundId,
      session_id: sessionId,
      sequence: newSequence,
      status: "in_progress",
      generation_reason: firstRoundRedraw
        ? "Round 1 redrawn by the host from the players present."
        : `Round ${newSequence} generated automatically after Round ${latestRound.sequence} was fully scored.`,
      seed_used: roundSeed,
      generated_at: now,
    });

    for (const match of result.matches) {
      const matchId = localUuid();
      const pairAId = pairByPlayerIdLocal.get(match.teamA[0]) ?? null;
      const pairBId = pairByPlayerIdLocal.get(match.teamB[0]) ?? null;
      local.matches.push({
        id: matchId,
        round_id: newRoundId,
        court_id: availableCourts[match.courtIndex].id,
        pair_a_id: pairAId && pairBId ? pairAId : null,
        pair_b_id: pairAId && pairBId ? pairBId : null,
        score_a: null,
        score_b: null,
        outcome: null,
        status: "not_started",
      });
      for (const playerId of match.teamA) local.participants.push({ match_id: matchId, player_id: playerId, side: "A" });
      for (const playerId of match.teamB) local.participants.push({ match_id: matchId, player_id: playerId, side: "B" });
    }

    for (const playerId of result.restingIds) {
      local.rests.push({ round_id: newRoundId, player_id: playerId, consecutive_rest_count: 0 });
    }

    if (!opts.dryRun) saveLocalSession(local);
    return { roundId: newRoundId, sequence: newSequence };
  }

  // Mark the round that was just completed as scored, and persist the new
  // one, in parallel — neither write depends on the other's result (the new
  // round doesn't reference the old round's status).
  const [{ error: markScoredError }, { data: newRoundRow, error: newRoundError }] = await Promise.all([
    firstRoundRedraw
      ? Promise.resolve({ error: null })
      : supabase.from("rounds").update({ status: "scored" }).eq("id", latestRound.id),
    supabase
      .from("rounds")
      .insert({
        session_id: sessionId,
        sequence: newSequence,
        status: "in_progress",
        generation_reason: firstRoundRedraw
        ? "Round 1 redrawn by the host from the players present."
        : `Round ${newSequence} generated automatically after Round ${latestRound.sequence} was fully scored.`,
        seed_used: roundSeed,
      })
      .select("id")
      .single(),
  ]);
  if (markScoredError) throw markScoredError;
  if (newRoundError) throw newRoundError;
  // TS can't infer from newRoundError being null that newRoundRow is
  // non-null — they're two separately-typed values pulled out of the same
  // Promise.all tuple, not one result TS can narrow together. This check is
  // the real narrowing point for every `newRoundRow.id` use below.
  if (!newRoundRow) throw new Error("Failed to create the new round — no row was returned.");
  // Pulled out as a plain string, not left as `newRoundRow.id` — TypeScript's
  // null-narrowing above doesn't reach inside `insertRests`, a nested
  // function defined further down that closes over `newRoundRow`. A plain
  // `string` local has no null to narrow, so it's safe to use anywhere below,
  // closures included.
  const newRoundId = newRoundRow.id;

  // Fixed Partner only — pairId here is already the real pairs.id (see the
  // reconstruction above), so no tempId remapping is needed like
  // sessionActions.ts does at session creation.
  const pairByPlayerId = needsPairs ? buildPairByPlayerId(pairs) : new Map<string, string>();

  // Bulk-insert every match for this round in ONE round trip (instead of
  // looping match-by-match, each doing its own insert), and the resting-
  // players insert alongside it — round_rests only needs newRoundRow.id, not
  // anything from the matches insert, so the two run in parallel. court_id
  // is unique within a round, so it's a safe correlation key back to each
  // match's id without depending on the array coming back in insert order.
  const matchInserts = result.matches.map((match) => {
    const courtId = availableCourts[match.courtIndex].id;
    const pairAId = pairByPlayerId.get(match.teamA[0]);
    const pairBId = pairByPlayerId.get(match.teamB[0]);
    return {
      round_id: newRoundId,
      court_id: courtId,
      status: "not_started" as const,
      ...(pairAId && pairBId ? { pair_a_id: pairAId, pair_b_id: pairBId } : {}),
    };
  });

  async function insertRests(): Promise<{ error: unknown }> {
    if (result.restingIds.length === 0) return { error: null };
    const { error } = await supabase.from("round_rests").insert(
      result.restingIds.map((playerId) => ({
        round_id: newRoundId,
        player_id: playerId,
        consecutive_rest_count: 0,
      })),
    );
    return { error };
  }

  const [matchInsertResult, restsInsertResult] = await Promise.all([
    supabase.from("matches").insert(matchInserts).select("id, court_id"),
    insertRests(),
  ]);
  if (matchInsertResult.error) throw matchInsertResult.error;
  if (restsInsertResult.error) throw restsInsertResult.error;

  const matchIdByCourtId = new Map((matchInsertResult.data ?? []).map((m) => [m.court_id, m.id]));
  const allParticipantsInsert = result.matches.flatMap((match) => {
    const courtId = availableCourts[match.courtIndex].id;
    const matchId = matchIdByCourtId.get(courtId)!;
    return [
      ...match.teamA.map((playerId) => ({ match_id: matchId, player_id: playerId, side: "A" as const })),
      ...match.teamB.map((playerId) => ({ match_id: matchId, player_id: playerId, side: "B" as const })),
    ];
  });
  const { error: participantsInsertError } = await supabase.from("match_participants").insert(allParticipantsInsert);
  if (participantsInsertError) throw participantsInsertError;

  return { roundId: newRoundId, sequence: newSequence };
}

/**
 * Loads a session's rounds (oldest→newest) and returns the latest + the one
 * before it. Used by delete/regenerate, which both only ever touch the live
 * (latest) round and need the prior round to fall back to. Throws if there's
 * only one round, since neither op is valid on the first draw (there'd be no
 * prior round to regenerate from, and deleting it would leave a live session
 * with no rounds at all).
 */
async function loadLatestTwoRounds(
  sessionId: string,
  opts: { allowSingle?: boolean } = {},
): Promise<{ latestId: string; latestSeq: number; prevId: string | null }> {
  const localForRounds = getLocalSession(sessionId);
  let rounds: { id: string; sequence: number }[] | null;
  if (localForRounds) {
    rounds = localForRounds.rounds.slice().sort((a, b) => a.sequence - b.sequence);
  } else {
    const { data, error } = await supabase
      .from("rounds")
      .select("id, sequence")
      .eq("session_id", sessionId)
      .order("sequence", { ascending: true });
    if (error) throw error;
    rounds = data;
  }
  if (!rounds || rounds.length === 0) throw new Error("This session has no rounds yet.");
  if (rounds.length < 2 && !opts.allowSingle) {
    throw new Error("This is the first round — there's nothing before it to fall back to. Add or remove players and it'll apply on the next round.");
  }
  const latest = rounds[rounds.length - 1];
  const prev = rounds[rounds.length - 2] ?? null;
  return { latestId: latest.id, latestSeq: latest.sequence, prevId: prev?.id ?? null };
}

/**
 * Deletes the current (latest) round entirely — its matches, participants and
 * rests all cascade away via FK (0001_init.sql) — and hands the "live round"
 * role back to the previous round by flipping it from 'scored' to
 * 'in_progress'. The host lands back on that round, able to re-score it or
 * generate the next one again.
 */
/** Owner-only lineup fix (0033): swap two players within a round — trade two on
 * court, or pull a rester on. Server-gated to a single account and only allowed
 * before any score is entered. */
export async function swapRoundPlayers(roundId: string, playerA: string, playerB: string): Promise<void> {
  // Local first. A device-held session has no server rows worth swapping, and
  // the host's screen reads localStorage — so the RPC alone made the chips
  // inert: tap two, nothing moves. Replication carries the new lineup up.
  const localResult = swapLocalRoundPlayers(roundId, playerA, playerB);
  if (localResult === "locked") {
    throw new Error("Lineups are locked once scoring has started.");
  }
  if (localResult === "ok") {
    const sessionId = localSessionIdForRound(roundId);
    if (sessionId) void replicateSession(sessionId);
    return;
  }

  const { error } = await supabase.rpc("swap_round_players", { p_round_id: roundId, p_player_a: playerA, p_player_b: playerB });
  if (error) throw new Error(error.message);
}

export async function deleteCurrentRound(sessionId: string): Promise<void> {
  const { latestId, prevId } = await loadLatestTwoRounds(sessionId);
  if (!prevId) throw new Error("This is the first round — there's nothing before it to go back to.");

  // Local session: delete the round and everything hanging off it by hand.
  // The database does this with ON DELETE CASCADE; here the cascade is ours
  // to perform, and forgetting one of these three tables would leave orphan
  // rows that 0060 would happily upload — matches pointing at a round that
  // no longer exists.
  const local = getLocalSession(sessionId);
  if (local) {
    const doomed = new Set(local.matches.filter((m) => m.round_id === latestId).map((m) => m.id));
    local.matches = local.matches.filter((m) => m.round_id !== latestId);
    local.participants = local.participants.filter((mp) => !doomed.has(mp.match_id));
    local.rests = local.rests.filter((r) => r.round_id !== latestId);
    local.rounds = local.rounds.filter((r) => r.id !== latestId);
    noteDiscardedRound(local, latestId);
    const prev = local.rounds.find((r) => r.id === prevId);
    if (prev) prev.status = "in_progress";
    saveLocalSession(local);
    return;
  }

  const { error: deleteError } = await supabase.from("rounds").delete().eq("id", latestId);
  if (deleteError) throw deleteError;
  const { error: reopenError } = await supabase.from("rounds").update({ status: "in_progress" }).eq("id", prevId);
  if (reopenError) throw reopenError;
}

/**
 * Throws — without touching anything — if redrawing the latest round would
 * leave the session unable to build a replacement.
 *
 * Mirrors the two conditions `generateNextRound` fails on once the round is
 * already gone: the round it will treat as "the one just completed" must be
 * fully scored, and there must be enough active players and available courts
 * to fill at least one court.
 */
async function assertRegenerable(sessionId: string): Promise<void> {
  // Local session: the same three checks, against the local rows. Skipping
  // this branch made every guard here read an empty result — no courts, no
  // active players — so Randomize refused with "No courts are available" on a
  // session that had two.
  const local = getLocalSession(sessionId);
  if (local) {
    const courts = local.courts.filter((c) => c.available);
    const active = local.players.filter((p) => p.status === "active");
    if (courts.length === 0) {
      throw new Error("No courts are available — turn at least one back on before redrawing this round.");
    }
    if (active.length < 4) {
      throw new Error("A round needs at least 4 active players. Add someone back before redrawing.");
    }
    const ordered = local.rounds.slice().sort((a, b) => a.sequence - b.sequence);
    const prevRound = ordered[ordered.length - 2];
    if (!prevRound) return;
    const prevMatchList = local.matches.filter((m) => m.round_id === prevRound.id);
    if (prevMatchList.length === 0 || prevMatchList.some((m) => m.status !== "final")) {
      throw new Error(
        "The round before this one isn't fully scored yet, so there's nothing to redraw from. Score it first.",
      );
    }
    return;
  }

  const [roundsResult, courtsResult, playersResult] = await Promise.all([
    supabase.from("rounds").select("id, sequence").eq("session_id", sessionId).order("sequence", { ascending: true }),
    supabase.from("courts").select("id").eq("session_id", sessionId).eq("available", true),
    supabase.from("players").select("id").eq("session_id", sessionId).eq("status", "active"),
  ]);
  if (roundsResult.error) throw roundsResult.error;
  if (courtsResult.error) throw courtsResult.error;
  if (playersResult.error) throw playersResult.error;

  if ((courtsResult.data ?? []).length === 0) {
    throw new Error("No courts are available — turn at least one back on before redrawing this round.");
  }
  if ((playersResult.data ?? []).length < 4) {
    throw new Error("A round needs at least 4 active players. Add someone back before redrawing.");
  }

  const rounds = roundsResult.data ?? [];
  const prev = rounds[rounds.length - 2];
  if (!prev) return; // loadLatestTwoRounds already rejected a single-round session
  const { data: prevMatches, error: matchError } = await supabase
    .from("matches")
    .select("id, status")
    .eq("round_id", prev.id);
  if (matchError) throw matchError;
  const prevList = prevMatches ?? [];
  if (prevList.length === 0 || prevList.some((m) => m.status !== "final")) {
    throw new Error(
      "The round before this one isn't fully scored yet, so there's nothing to redraw from. Score it first.",
    );
  }
}

/**
 * Redraws the current (latest) round in place: deletes it, then regenerates a
 * round at the same sequence from the CURRENT active roster and courts.
 *
 *  - "Refresh" (randomize = false): deterministic redraw. Same seed as before,
 *    so if nothing changed the draw is identical — but a player marked as left
 *    (or a newly added one, or a court toggled) after the round was generated
 *    is now picked up, since generation re-reads the live roster.
 *  - "Randomize" (randomize = true): a fresh random seed, so the same fair
 *    engine (which already favours the least-played to play and avoids
 *    back-to-back rests) produces a different, "colourful" arrangement.
 *
 * Any scores already entered in the current round are discarded with it — the
 * caller confirms that first.
 */
export async function regenerateCurrentRound(sessionId: string, opts: { randomize: boolean }): Promise<GenerateNextRoundResult> {
  // Round 1 too (Nov 2026): a host whose player hasn't arrived marks them
  // "not here yet" and redraws the first round without them. Before, only an
  // admin could fix it, from the console.
  const { latestId, prevId } = await loadLatestTwoRounds(sessionId, { allowSingle: true });
  // Check BEFORE deleting anything. This used to delete first and regenerate
  // second, so any condition that made generation throw — the previous round
  // not fully scored, or the active roster having dropped below a full court —
  // left the round deleted and nothing to put in its place. One tap, one round
  // gone, permanently, with only an error toast to show for it.
  await assertRegenerable(sessionId);

  // Local session: the same delete, done by hand with its cascade. Without
  // this branch Randomize hit the server, matched no rows, reported success,
  // and then generateNextRound refused because the round it was meant to
  // replace was still sitting there — so the button did nothing at all.
  const localForRegen = getLocalSession(sessionId);
  if (localForRegen) {
    const doomed = new Set(localForRegen.matches.filter((m) => m.round_id === latestId).map((m) => m.id));
    localForRegen.matches = localForRegen.matches.filter((m) => m.round_id !== latestId);
    localForRegen.participants = localForRegen.participants.filter((mp) => !doomed.has(mp.match_id));
    localForRegen.rests = localForRegen.rests.filter((r) => r.round_id !== latestId);
    localForRegen.rounds = localForRegen.rounds.filter((r) => r.id !== latestId);
    noteDiscardedRound(localForRegen, latestId);
    saveLocalSession(localForRegen);
  } else {
    const { error: deleteError } = await supabase.from("rounds").delete().eq("id", latestId);
    if (deleteError) throw deleteError;
  }
  // A large, non-negative integer seed keeps mulberry32 well-distributed. Vary
  // it only for randomize; refresh reuses generateNextRound's deterministic seed.
  const randomSeed = opts.randomize ? Math.floor(Math.random() * 2_000_000_000) : undefined;
  // On Randomize, also tell generation to ignore the standings ladder so rank-
  // based formats (Mexicano / Mix Mexicano) produce a genuinely random draw
  // rather than just reshuffling within the same court tiers.
  return generateNextRound(sessionId, randomSeed, opts.randomize, { firstRound: prevId === null });
}
export interface RedrawRemainingResult {
  /** The rounds that were replaced, in order. They keep their numbers. */
  sequences: number[];
  /** First and last of them (kept for older callers). */
  fromSequence: number;
  toSequence: number;
  /** How many rounds were redrawn. */
  rounds: number;
  /** Active players the new draw was built from. */
  players: number;
}

export interface RedrawPreview {
  /** Every round with no score in it yet, wherever it sits in the order. */
  sequences: number[];
  fromSequence: number;
  toSequence: number;
  rounds: number;
}

/** "4, 6, 8–10": round numbers the way a host would say them. */
export function describeSequences(seqs: number[]): string {
  const sorted = [...seqs].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    parts.push(j === i ? `${sorted[i]}` : j === i + 1 ? `${sorted[i]}, ${sorted[j]}` : `${sorted[i]}–${sorted[j]}`);
    i = j + 1;
  }
  return parts.join(", ");
}

// ---------------------------------------------------------------------------
// The whole drawn night of a pre-drawn session (Americano and relatives), read
// the same way from the device or the server, so redrawing and adding rounds
// can carry what has already happened into the new draw.
// ---------------------------------------------------------------------------

interface NightRound {
  id: string;
  sequence: number;
  status: string;
  /** Any court in it has a score. Played rounds are never touched. */
  played: boolean;
  result: RoundResult;
}

interface Night {
  local: LocalSession | null;
  session: { format: string; scheduling_seed: number; status: string; fixed_partner_style: string | null };
  courts: { id: string }[];
  /** Still in the draw, in join order. */
  activePlayers: { id: string; gender: string | null; team_side: string | null; preferred_side: string | null }[];
  /** Fixed Partner: the pairs whose two players are both still in. */
  pairs: Pair[];
  isFixedPartner: boolean;
  /** Oldest first. */
  rounds: NightRound[];
}

const sideOf = (raw: string | null | undefined): "L" | "R" | null => {
  // "L"/"R" for someone who joined by code, "left"/"right" for someone typed in.
  const v = (raw ?? "").toString().trim().toLowerCase();
  return v.startsWith("l") ? "L" : v.startsWith("r") ? "R" : null;
};

function nightRounds(
  rounds: { id: string; sequence: number; status: string }[],
  matches: { id: string; round_id: string; court_id: string; status: string; score_a: number | null; score_b: number | null }[],
  participants: { match_id: string; player_id: string; side: string }[],
  rests: { round_id: string; player_id: string }[],
  courtOrder: Map<string, number>,
): NightRound[] {
  const partsByMatch = new Map<string, { player_id: string; side: string }[]>();
  for (const p of participants) {
    const list = partsByMatch.get(p.match_id) ?? [];
    list.push(p);
    partsByMatch.set(p.match_id, list);
  }
  return rounds
    .slice()
    .sort((a, b) => a.sequence - b.sequence)
    .map((r) => {
      const ms = matches
        .filter((m) => m.round_id === r.id)
        .sort((a, b) => (courtOrder.get(a.court_id) ?? 0) - (courtOrder.get(b.court_id) ?? 0));
      const result: RoundResult = {
        courtsUsed: ms.length,
        matches: ms.flatMap((m, i) => {
          const ps = partsByMatch.get(m.id) ?? [];
          const a = ps.filter((p) => p.side === "A").map((p) => p.player_id);
          const b = ps.filter((p) => p.side === "B").map((p) => p.player_id);
          return a.length === 2 && b.length === 2 ? [{ courtIndex: i, teamA: [a[0], a[1]] as [PlayerId, PlayerId], teamB: [b[0], b[1]] as [PlayerId, PlayerId] }] : [];
        }),
        restingIds: rests.filter((x) => x.round_id === r.id).map((x) => x.player_id),
        explanation: "",
      };
      return {
        id: r.id,
        sequence: r.sequence,
        status: r.status,
        played: ms.some((m) => m.status === "final" || m.score_a !== null || m.score_b !== null),
        result,
      };
    });
}

async function loadNight(sessionId: string): Promise<Night> {
  const local = getLocalSession(sessionId);
  if (local) {
    const courtsAll = local.courts.slice().sort((a, b) => a.ordinal - b.ordinal);
    const courtOrder = new Map(courtsAll.map((c, i) => [c.id, i]));
    const activePlayers = local.players
      .filter((p) => p.status === "active")
      .slice()
      .sort((a, b) => a.joined_at.localeCompare(b.joined_at) || a.id.localeCompare(b.id))
      .map((p) => ({ id: p.id, gender: p.gender ?? null, team_side: p.team_side ?? null, preferred_side: (p.preferred_side ?? null) as string | null }));
    const isFixedPartner = local.session.fixed_partner_style != null || local.session.format === "fixed_partner";
    const activeIds = new Set(activePlayers.map((p) => p.id));
    return {
      local,
      session: local.session,
      courts: courtsAll.filter((c) => c.available),
      activePlayers,
      isFixedPartner,
      pairs: isFixedPartner
        ? local.pairs
            .filter((pr) => activeIds.has(pr.player_a_id) && activeIds.has(pr.player_b_id))
            .map((pr) => ({ pairId: pr.id, playerA: pr.player_a_id, playerB: pr.player_b_id }))
        : [],
      rounds: nightRounds(local.rounds, local.matches, local.participants, local.rests, courtOrder),
    };
  }

  const [sessionRes, courtsRes, playersRes, roundsRes] = await Promise.all([
    supabase.from("sessions").select("format, scheduling_seed, status, fixed_partner_style").eq("id", sessionId).single(),
    supabase.from("courts").select("id, ordinal, available").eq("session_id", sessionId).order("ordinal", { ascending: true }),
    supabase
      .from("players")
      .select("id, gender, team_side, preferred_side")
      .eq("session_id", sessionId)
      .eq("status", "active")
      .order("joined_at", { ascending: true })
      .order("id", { ascending: true }),
    supabase.from("rounds").select("id, sequence, status").eq("session_id", sessionId).order("sequence", { ascending: true }),
  ]);
  if (sessionRes.error) throw sessionRes.error;
  if (!sessionRes.data) throw new Error("Session not found.");
  if (courtsRes.error) throw courtsRes.error;
  if (playersRes.error) throw playersRes.error;
  if (roundsRes.error) throw roundsRes.error;
  const session = sessionRes.data;
  const roundRows = roundsRes.data ?? [];
  const roundIds = roundRows.map((r) => r.id);

  let matchRows: { id: string; round_id: string; court_id: string; status: string; score_a: number | null; score_b: number | null }[] = [];
  let partRows: { match_id: string; player_id: string; side: string }[] = [];
  let restRows: { round_id: string; player_id: string }[] = [];
  if (roundIds.length > 0) {
    const [mRes, rRes] = await Promise.all([
      supabase.from("matches").select("id, round_id, court_id, status, score_a, score_b").in("round_id", roundIds),
      supabase.from("round_rests").select("round_id, player_id").in("round_id", roundIds),
    ]);
    if (mRes.error) throw mRes.error;
    if (rRes.error) throw rRes.error;
    matchRows = mRes.data ?? [];
    restRows = rRes.data ?? [];
    const matchIds = matchRows.map((m) => m.id);
    if (matchIds.length > 0) {
      const pRes = await supabase.from("match_participants").select("match_id, player_id, side").in("match_id", matchIds);
      if (pRes.error) throw pRes.error;
      partRows = pRes.data ?? [];
    }
  }

  const courtsAll = courtsRes.data ?? [];
  const courtOrder = new Map(courtsAll.map((c, i) => [c.id, i]));
  const activePlayers = playersRes.data ?? [];
  const isFixedPartner = session.fixed_partner_style != null || session.format === "fixed_partner";
  let pairs: Pair[] = [];
  if (isFixedPartner) {
    const { data: pairRows, error: pairError } = await supabase.from("pairs").select("id, player_a_id, player_b_id").eq("session_id", sessionId);
    if (pairError) throw pairError;
    const activeIds = new Set(activePlayers.map((p) => p.id));
    // A pair with one player gone can't be scheduled as a pair. Dropping it is
    // the only honest option: silently re-partnering someone would change who
    // they're playing with for the rest of the night without telling them.
    pairs = (pairRows ?? [])
      .filter((p) => activeIds.has(p.player_a_id) && activeIds.has(p.player_b_id))
      .map((p) => ({ pairId: p.id, playerA: p.player_a_id, playerB: p.player_b_id }));
  }
  return {
    local: null,
    session,
    courts: courtsAll.filter((c) => c.available),
    activePlayers,
    isFixedPartner,
    pairs,
    rounds: nightRounds(roundRows, matchRows, partRows, restRows, courtOrder),
  };
}

/** Every refusal before anything is touched. */
function assertCanDraw(night: Night, verb: "redraw" | "add"): void {
  if (night.session.status !== "live") throw new Error(verb === "redraw" ? "Only a live session can be redrawn." : "Rounds can only be added to a live session.");
  if (!isFullyPreGeneratedFormat(night.session.format, night.session.fixed_partner_style)) {
    throw new Error(
      verb === "redraw"
        ? "This format draws each round as it goes, so there are no future rounds to redraw — the next one already uses whoever is still playing."
        : "This format draws each round as it goes — use the next-round button instead.",
    );
  }
  const doing = verb === "redraw" ? "redrawing" : "adding rounds";
  if (night.courts.length === 0) throw new Error(`No courts are available — turn at least one back on before ${doing}.`);
  if (night.activePlayers.length < 4) throw new Error(`A round needs at least 4 active players. Add someone back before ${doing}.`);
  if (night.isFixedPartner && night.pairs.length < 2) throw new Error(`${verb === "redraw" ? "Redrawing" : "Adding rounds"} needs at least two complete pairs still playing.`);
}

function drawFor(night: Night, count: number, seed: number, prior: SchedulePrior): RoundResult[] {
  return generateInitialRounds({
    players: night.activePlayers.map((p) => ({
      id: p.id,
      gender: (p.gender as Gender) ?? "M",
      teamSide: (p.team_side as "A" | "B" | null) ?? null,
      side: sideOf(p.preferred_side),
    })),
    courtsAvailable: night.courts.length,
    format: night.session.format as ScheduleFormat,
    schedulingSeed: seed,
    roundCount: count,
    fixedPartnerStyle: (night.session.fixed_partner_style as "round_robin" | "rank_based" | null) ?? null,
    pairs: night.isFixedPartner ? night.pairs : undefined,
    prior,
  });
}

/**
 * Writes drawn rounds at the given sequence numbers, on the device or the
 * server, replacing any existing rounds listed in `replace` (only now, after
 * the new ones were built).
 */
async function writeRounds(
  sessionId: string,
  night: Night,
  drawn: RoundResult[],
  sequences: number[],
  statusBySeq: Map<number, string>,
  reason: string,
  seed: number,
  replace: NightRound[],
): Promise<void> {
  const pairByPlayer = night.isFixedPartner ? buildPairByPlayerId(night.pairs) : new Map<string, string>();
  const courts = night.courts;

  if (night.local) {
    const local = night.local;
    const doomedRoundIds = new Set(replace.map((r) => r.id));
    const doomedMatchIds = new Set(local.matches.filter((m) => doomedRoundIds.has(m.round_id)).map((m) => m.id));
    local.rounds = local.rounds.filter((r) => !doomedRoundIds.has(r.id));
    for (const id of doomedRoundIds) noteDiscardedRound(local, id);
    local.matches = local.matches.filter((m) => !doomedRoundIds.has(m.round_id));
    local.participants = local.participants.filter((mp) => !doomedMatchIds.has(mp.match_id));
    local.rests = local.rests.filter((rr) => !doomedRoundIds.has(rr.round_id));

    const now = new Date().toISOString();
    drawn.forEach((round, i) => {
      const sequence = sequences[i];
      const roundId = localUuid();
      local.rounds.push({
        id: roundId,
        session_id: sessionId,
        sequence,
        status: (statusBySeq.get(sequence) ?? "planned") as LocalSession["rounds"][number]["status"],
        generation_reason: reason,
        seed_used: seed + i + 1,
        generated_at: now,
      });
      for (const match of round.matches) {
        const matchId = localUuid();
        const pairAId = pairByPlayer.get(match.teamA[0]) ?? null;
        const pairBId = pairByPlayer.get(match.teamB[0]) ?? null;
        local.matches.push({
          id: matchId,
          round_id: roundId,
          court_id: courts[match.courtIndex].id,
          pair_a_id: pairAId && pairBId ? pairAId : null,
          pair_b_id: pairAId && pairBId ? pairBId : null,
          score_a: null,
          score_b: null,
          outcome: null,
          status: "not_started",
        });
        for (const playerId of match.teamA) local.participants.push({ match_id: matchId, player_id: playerId, side: "A" });
        for (const playerId of match.teamB) local.participants.push({ match_id: matchId, player_id: playerId, side: "B" });
      }
      for (const playerId of round.restingIds) {
        local.rests.push({ round_id: roundId, player_id: playerId, consecutive_rest_count: 0 });
      }
    });
    local.rounds.sort((a, b) => a.sequence - b.sequence);
    saveLocalSession(local);
    return;
  }

  // Rounds cascade to matches, participants and rests.
  if (replace.length > 0) {
    const { error } = await supabase.from("rounds").delete().in("id", replace.map((r) => r.id));
    if (error) throw error;
  }
  const { data: newRounds, error: insertRoundsError } = await supabase
    .from("rounds")
    .insert(
      drawn.map((_, i) => ({
        session_id: sessionId,
        sequence: sequences[i],
        status: (statusBySeq.get(sequences[i]) ?? "planned") as "planned" | "in_progress" | "scored" | "superseded",
        generation_reason: reason,
        seed_used: seed + i + 1,
      })),
    )
    .select("id, sequence");
  if (insertRoundsError) throw insertRoundsError;
  const roundIdBySequence = new Map((newRounds ?? []).map((r) => [r.sequence, r.id]));

  const matchInserts: { round_id: string; court_id: string; status: "not_started"; pair_a_id?: string; pair_b_id?: string }[] = [];
  const restInserts: { round_id: string; player_id: string; consecutive_rest_count: number }[] = [];
  drawn.forEach((round, i) => {
    const roundId = roundIdBySequence.get(sequences[i])!;
    for (const match of round.matches) {
      const pairAId = pairByPlayer.get(match.teamA[0]);
      const pairBId = pairByPlayer.get(match.teamB[0]);
      matchInserts.push({
        round_id: roundId,
        court_id: courts[match.courtIndex].id,
        status: "not_started",
        ...(pairAId && pairBId ? { pair_a_id: pairAId, pair_b_id: pairBId } : {}),
      });
    }
    for (const playerId of round.restingIds) restInserts.push({ round_id: roundId, player_id: playerId, consecutive_rest_count: 0 });
  });
  const [{ data: newMatches, error: insertMatchesError }, restRes] = await Promise.all([
    supabase.from("matches").insert(matchInserts).select("id, round_id, court_id"),
    restInserts.length > 0 ? supabase.from("round_rests").insert(restInserts) : Promise.resolve({ error: null }),
  ]);
  if (insertMatchesError) throw insertMatchesError;
  if (restRes.error) throw restRes.error;

  const matchIdByRoundCourt = new Map((newMatches ?? []).map((m) => [`${m.round_id}|${m.court_id}`, m.id]));
  const participantInserts: { match_id: string; player_id: string; side: "A" | "B" }[] = [];
  drawn.forEach((round, i) => {
    const roundId = roundIdBySequence.get(sequences[i])!;
    for (const match of round.matches) {
      const matchId = matchIdByRoundCourt.get(`${roundId}|${courts[match.courtIndex].id}`)!;
      participantInserts.push(
        ...match.teamA.map((id) => ({ match_id: matchId, player_id: id, side: "A" as const })),
        ...match.teamB.map((id) => ({ match_id: matchId, player_id: id, side: "B" as const })),
      );
    }
  });
  if (participantInserts.length > 0) {
    const { error } = await supabase.from("match_participants").insert(participantInserts);
    if (error) throw error;
  }
}

/**
 * Which rounds a redraw would replace, without touching anything: every round
 * with no score in it, wherever it sits. Rounds can be played out of order
 * (round 5 while someone for round 3 is still parking), so "everything after
 * the last scored round" would throw away nothing in the gaps and keep stale
 * rounds behind it.
 *
 * Exported so the button can name the exact rounds in its confirmation. A host
 * standing on a court should never tap something called "redraw" and find out
 * afterwards what it redrew.
 */
export async function previewRedrawRemaining(sessionId: string): Promise<RedrawPreview | null> {
  const night = await loadNight(sessionId);
  const sequences = night.rounds.filter((r) => !r.played).map((r) => r.sequence);
  if (sequences.length === 0) return null;
  return { sequences, fromSequence: sequences[0], toSequence: sequences[sequences.length - 1], rounds: sequences.length };
}

/**
 * Redraw every unplayed round of a pre-drawn session from the current roster.
 *
 * WHY THIS EXISTS. Americano and its relatives lay the whole schedule out at
 * session start, with everyone written into it. Someone who goes home (or
 * hasn't arrived) stays on every future court until the host redraws.
 *
 * WHAT IT KEEPS. Every round with a score in it, wherever it is — those were
 * played and their results are real. Only rounds with no score are replaced,
 * at the same numbers, so "round 9" is still round 9.
 *
 * WHAT IT CARRIES IN (Nov 2026). The new draw starts from what the played
 * rounds already did: games played, who partnered and faced whom, who sat out
 * last. Before, it started from zero, so after a redraw someone could get the
 * partner they'd already had twice, and a latecomer wasn't caught up.
 *
 * WHY IT'S A BUTTON AND NOT AUTOMATIC. Marking someone as left shouldn't
 * silently rewrite a schedule the host may have already read out.
 */
export async function redrawRemainingRounds(sessionId: string): Promise<RedrawRemainingResult> {
  const night = await loadNight(sessionId);
  assertCanDraw(night, "redraw");
  const targets = night.rounds.filter((r) => !r.played);
  if (targets.length === 0) throw new Error("Every round has been played or scored — there's nothing left to redraw.");
  const prior = priorFromRounds(night.rounds.filter((r) => r.played).map((r) => r.result));

  // Derived, not random: a host who taps Redraw twice because they weren't
  // sure it worked gets the same schedule, not a third arrangement.
  const seed = night.session.scheduling_seed + targets[0].sequence * 7919 + night.activePlayers.length;
  const drawn = drawFor(night, targets.length, seed, prior);
  if (drawn.length === 0) throw new Error("Couldn't build a schedule from the players still in. Nothing has been changed.");

  const sequences = targets.slice(0, drawn.length).map((r) => r.sequence);
  // Keep whatever status each replaced round carried (round 1 of a pre-drawn
  // session is in_progress; forcing "planned" would leave none marked live).
  const statusBySeq = new Map(targets.map((r) => [r.sequence, r.status]));
  await writeRounds(sessionId, night, drawn, sequences, statusBySeq, "Unplayed rounds redrawn from the current roster.", seed, targets);
  return {
    sequences,
    fromSequence: sequences[0],
    toSequence: sequences[sequences.length - 1],
    rounds: sequences.length,
    players: night.activePlayers.length,
  };
}

export interface AddRoundsResult {
  sequences: number[];
  players: number;
}

/**
 * Adds `count` rounds to the end of a pre-drawn session in one go, drawn to
 * continue the night's balance: everything already played or planned counts,
 * so nobody gets a partner again while there's someone they haven't had.
 *
 * Before Nov 2026 the only way past the last round was the next-round button,
 * one round at a time, each drawn on its own — the same corner-painting the
 * whole-night balancer exists to prevent.
 */
export async function addRounds(sessionId: string, count: number): Promise<AddRoundsResult> {
  const n = Math.floor(count);
  if (!(n >= 1 && n <= 30)) throw new Error("Add between 1 and 30 rounds.");
  const night = await loadNight(sessionId);
  assertCanDraw(night, "add");
  const prior = priorFromRounds(night.rounds.map((r) => r.result));
  const last = night.rounds.reduce((m, r) => Math.max(m, r.sequence), 0);
  const seed = night.session.scheduling_seed + (last + 1) * 7919 + night.activePlayers.length * 31 + n;
  const drawn = drawFor(night, n, seed, prior);
  if (drawn.length === 0) throw new Error("Couldn't build rounds from the players still in. Nothing has been changed.");
  const sequences = drawn.map((_, i) => last + 1 + i);
  await writeRounds(
    sessionId,
    night,
    drawn,
    sequences,
    new Map(),
    `${drawn.length === 1 ? "Round" : "Rounds"} added by the host after round ${last}.`,
    seed,
    [],
  );
  return { sequences, players: night.activePlayers.length };
}

/**
 * The fewest added rounds (up to `max`) after which everyone in each group has
 * played the same number of games, or null if none does. Each group is the
 * games everyone in it has played or is down to play, and how many of them
 * are on court each round (Team Sparring: each team on its own; Fixed
 * Partner: count pairs, not players).
 */
export function roundsForEvenGames(groups: { counts: number[]; perRound: number }[], max = 12): number | null {
  for (let r = 1; r <= max; r++) {
    const ok = groups.every(({ counts, perRound }) => {
      if (counts.length === 0) return true;
      const total = counts.reduce((a, b) => a + b, 0) + r * perRound;
      if (total % counts.length !== 0) return false;
      const target = total / counts.length;
      return counts.every((c) => c <= target && target - c <= r);
    });
    if (ok) return r;
  }
  return null;
}
