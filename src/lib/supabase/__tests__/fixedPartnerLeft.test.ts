import { describe, it, expect, beforeEach, vi } from "vitest";
vi.mock("../../supabase/client", () => ({
  supabase: { rpc: () => Promise.resolve({ data: null, error: null }) },
}));

const mem = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
  key: (i: number) => [...mem.keys()][i] ?? null,
  get length() {
    return mem.size;
  },
};

import { graphFromScorerSession, ScorerSession } from "../../offline/coHostMerge";
import { getLocalSession, saveLocalSession } from "../../offline/localSession";
import { markPlayerLeft, restorePlayer } from "../manageActions";
import { generateNextRound, regenerateCurrentRound } from "../roundActions";

/**
 * Fixed Partner: a player marked as left (Hamud, Dec 2026). Their pair kept
 * being drawn: Next Round, Refresh and Randomize all read every pair, not just
 * the pairs whose two players were still in.
 */

const SID = "5e550000-0000-0000-0000-0000000000dd";
const R1 = "r1000000-0000-0000-0000-0000000000d1";
const C1 = "c1000000-0000-0000-0000-0000000000d1";
const C2 = "c1000000-0000-0000-0000-0000000000d2";
const P = Array.from({ length: 8 }, (_, i) => `p20000${i}0-0000-0000-0000-000000000000`);
const PAIR = (i: number) => `a${i}000000-0000-0000-0000-000000000000`;

function night(style: "rank_based" | "round_robin", scored: boolean): ScorerSession {
  const done = scored ? { status: "final", outcome: "win_a", score_a: 15, score_b: 6, scored_at: "2026-12-09T12:30:00Z" } : { status: "not_started", outcome: null, score_a: null, score_b: null, scored_at: null };
  return {
    session: { id: SID, name: "Night", format: "mexicano", scoring_format: "fixed_21", ranking_basis: "points_first",
      fixed_partner_style: style, team_score_mode: null, min_players_per_court: 4, scheduling_seed: 7, status: "live",
      club_id: null, started_at: "2026-12-09T12:00:00Z", host_name: "H", is_host: true },
    courts: [{ id: C1, ordinal: 1, display_name: "Court 1", available: true }, { id: C2, ordinal: 2, display_name: "Court 2", available: true }],
    players: P.map((id, i) => ({ id, display_name: `P${i}`, gender: "M", status: "active" as const, team_side: null,
      preferred_side: null, matches_played: 1, rests: 0, joined_at: `2026-12-09T12:00:0${i}Z`, linked_user_id: null, avatar_url: null })),
    pairs: [0, 1, 2, 3].map((i) => ({ id: PAIR(i), label: `P${2 * i} & P${2 * i + 1}`, team_side: null, player_a_id: P[2 * i], player_b_id: P[2 * i + 1] })),
    round_rests: [], adjustments: [],
    rounds: [{ id: R1, sequence: 1, status: "in_progress", generation_reason: "initial", seed_used: 8, generated_at: "2026-12-09T12:00:00Z", added_by_scorer: null }],
    matches: [
      { id: "m1", round_id: R1, court_id: C1, pair_a_id: PAIR(0), pair_b_id: PAIR(1), ...done,
        participants: [{ player_id: P[0], side: "A" }, { player_id: P[1], side: "A" }, { player_id: P[2], side: "B" }, { player_id: P[3], side: "B" }] },
      { id: "m2", round_id: R1, court_id: C2, pair_a_id: PAIR(2), pair_b_id: PAIR(3), ...done,
        participants: [{ player_id: P[4], side: "A" }, { player_id: P[5], side: "A" }, { player_id: P[6], side: "B" }, { player_id: P[7], side: "B" }] },
    ],
  } as unknown as ScorerSession;
}

function hostPhone(style: "rank_based" | "round_robin", scored = true) {
  const g = graphFromScorerSession(night(style, scored));
  g.syncedAt = 1;
  saveLocalSession(g);
}

const onCourt = (sequence: number) => {
  const s = getLocalSession(SID)!;
  const r = s.rounds.find((x) => x.sequence === sequence)!;
  const ids = new Set(s.matches.filter((m) => m.round_id === r.id).map((m) => m.id));
  return s.participants.filter((p) => ids.has(p.match_id)).map((p) => p.player_id);
};

beforeEach(() => localStorage.clear());

describe("Fixed Partner: a player who left", () => {
  it("rank-based: the next round leaves their pair out", async () => {
    hostPhone("rank_based");
    await markPlayerLeft(P[2]);
    await generateNextRound(SID);
    const players = onCourt(2);
    expect(players).not.toContain(P[2]);
    expect(players).not.toContain(P[3]); // the partner can't play alone
    expect(players.length).toBe(4); // three pairs left: one court
  });

  it("round robin, past the drawn rounds: same", async () => {
    hostPhone("round_robin");
    await markPlayerLeft(P[5]);
    await generateNextRound(SID);
    expect(onCourt(2)).not.toContain(P[4]);
    expect(onCourt(2)).not.toContain(P[5]);
  });

  it("Refresh on round 1 redraws without them", async () => {
    hostPhone("rank_based", false);
    await markPlayerLeft(P[0]);
    await markPlayerLeft(P[1]);
    await regenerateCurrentRound(SID, { randomize: false });
    expect(onCourt(1)).not.toContain(P[0]);
    expect(onCourt(1)).not.toContain(P[1]);
  });

  it("restored, they're drawn again", async () => {
    hostPhone("rank_based");
    await markPlayerLeft(P[2]);
    await restorePlayer(P[2]);
    await generateNextRound(SID);
    expect(new Set(onCourt(2)).size).toBe(8);
  });
});
