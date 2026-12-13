import { beforeEach, describe, expect, it, vi } from "vitest"

const responses = new Map<string, unknown>()

vi.mock("@/lib/sources/fetcher", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/sources/fetcher")>()
  const respond = (url: string) => {
    for (const [fragment, body] of responses) {
      if (url.includes(fragment)) return body
    }
    throw new real.FetchError("HTTP 404 Not Found", 404, url)
  }
  return {
    ...real,
    fetchJson: vi.fn(async (url: string) => respond(url)),
    fetchJsonIfPublished: vi.fn(async (url: string) => {
      try {
        return respond(url)
      } catch (err) {
        if (err instanceof real.FetchError && err.status === 404) return null
        throw err
      }
    }),
  }
})

const { euroleagueAdapter } = await import("@/lib/sources/euroleague")

const teamLine = {
  team: { code: "OLY" },
  gamesPlayed: 15,
  pointsScored: 1290,
  twoPointersAttempted: 600,
  threePointersAttempted: 400,
  freeThrowsAttempted: 250,
  offensiveRebounds: 150,
  turnovers: 180,
}

beforeEach(() => {
  responses.clear()
  // Round 16's week has begun (Monday 00:00) but no game has been played.
  responses.set("/v2/", {
    data: [
      { round: 15, minGameStartDate: "2026-12-01T00:00:00" },
      { round: 16, minGameStartDate: "2026-12-07T00:00:00" },
      { round: 17, minGameStartDate: "2099-12-14T00:00:00" },
    ],
  })
  responses.set("teams/traditional", { teams: [teamLine] })
  responses.set("teams/opponentsTraditional", { teams: [teamLine] })
})

describe("EuroLeague team stats in a round week before tip-off", () => {
  it("falls back to the previous round when the current standings are a 404", async () => {
    responses.set("/rounds/15/basicstandings", {
      teams: [
        {
          position: 1,
          gamesPlayed: 15,
          gamesWon: 12,
          gamesLost: 3,
          pointsFor: 1290,
          pointsAgainst: 1170,
          club: { code: "OLY", name: "Olympiacos" },
        },
      ],
    })
    const rows = await euroleagueAdapter.fetchTeamStats()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ teamSourceId: "OLY", wins: 12, losses: 3 })
  })

  it("returns no rows instead of aborting the sync when no standings exist", async () => {
    await expect(euroleagueAdapter.fetchTeamStats()).resolves.toEqual([])
  })
})
