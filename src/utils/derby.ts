// GSCC Derby: a game between two of our own teams (two club teams drawn in
// the same division). The league lists it once, under the home team, with the
// other club team as the opponent. Nothing is stored: a fixture is a derby
// when its opponent is one of our teams, so any future one is found by itself.

// "GSCC Thunder Cats" and "ThunderCats" -> "thundercats". The club prefix and
// spacing vary between the league sheet and the season set-up. A whole-name
// match only: "Marin Bears" or "SV Tigers" are other clubs.
function teamKey(name: string): string {
    return (name || '')
        .toLowerCase()
        .replace(/^\s*(gscc|golden\s*state(\s*cc)?)\s+/, '')
        .replace(/[^a-z0-9]/g, '');
}

/**
 * The club team a fixture's opponent is, as our teams name it, or null when
 * the opponent is another club. `ourTeams` is the season's team names.
 */
export function derbyOpponent(fixture: { team: string; opponent: string }, ourTeams: string[]): string | null {
    const key = teamKey(fixture.opponent);
    if (!key || key === teamKey(fixture.team)) return null;
    return ourTeams.find((t) => teamKey(t) === key) ?? null;
}

export function isDerby(fixture: { team: string; opponent: string }, ourTeams: string[]): boolean {
    return derbyOpponent(fixture, ourTeams) !== null;
}

// ---- One fixture per team --------------------------------------------------
// Each team picks its own XI, so a derby is stored twice: the league's
// fixture under the home team, and a copy under the away team with the same
// game number (each with its own availability, selection and result). Where
// the public sees the game (schedule, feed), the pair shows as one.

interface DerbyCopy {
    seasonId?: string;
    gameNumber: string;
    team: string;
    opponent: string;
    isHomeTeam?: boolean;
}

const gameKey = (n: string) => (n || '').trim().replace(/^game\s*/i, '').replace(/^#\s*/, '').toLowerCase();

/** Two fixtures are the two sides of one derby: same game, each the other's opponent. */
export function isDerbyPair(a: DerbyCopy, b: DerbyCopy): boolean {
    return (
        (a.seasonId ?? '') === (b.seasonId ?? '') &&
        !!gameKey(a.gameNumber) &&
        gameKey(a.gameNumber) === gameKey(b.gameNumber) &&
        teamKey(a.team) !== teamKey(b.team) &&
        teamKey(a.team) === teamKey(b.opponent) &&
        teamKey(a.opponent) === teamKey(b.team)
    );
}

/**
 * The list with each derby pair shown once. `pick` chooses which copy stays
 * (default: the home team's); unpaired fixtures pass through in order.
 */
export function oneCopyPerDerby<T extends DerbyCopy>(fixtures: T[], pick: (a: T, b: T) => T = (a, b) => (b.isHomeTeam && !a.isHomeTeam ? b : a)): T[] {
    const dropped = new Set<T>();
    fixtures.forEach((f, i) => {
        if (dropped.has(f)) return;
        const partner = fixtures.slice(i + 1).find((g) => !dropped.has(g) && isDerbyPair(f, g));
        if (partner) dropped.add(pick(f, partner) === f ? partner : f);
    });
    return fixtures.filter((f) => !dropped.has(f));
}
