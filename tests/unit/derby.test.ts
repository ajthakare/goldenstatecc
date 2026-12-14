import { describe, it, expect } from 'vitest';
import { derbyOpponent, isDerby, isDerbyPair, oneCopyPerDerby } from '../../src/utils/derby';

const cats = { id: 'c', seasonId: 's1', gameNumber: '153', team: 'GSCC ThunderCats', opponent: 'GSCC Bears', isHomeTeam: true };
const bears = { id: 'b', seasonId: 's1', gameNumber: '153', team: 'GSCC Bears', opponent: 'GSCC ThunderCats', isHomeTeam: false };
const other = { id: 'o', seasonId: 's1', gameNumber: '154', team: 'GSCC Bulls', opponent: 'Marin Bears', isHomeTeam: true };

describe('derby stored once per team', () => {
    it('pairs the two sides of one game only', () => {
        expect(isDerbyPair(cats, bears)).toBe(true);
        expect(isDerbyPair(cats, { ...bears, gameNumber: 'Game #153' })).toBe(true);
        expect(isDerbyPair(cats, { ...bears, gameNumber: '160' })).toBe(false);
        expect(isDerbyPair(cats, { ...bears, seasonId: 's2' })).toBe(false);
        expect(isDerbyPair(cats, { ...cats, id: 'x' })).toBe(false);
        expect(isDerbyPair(cats, other)).toBe(false);
    });

    it('shows the pair once, the home copy by default, in place', () => {
        expect(oneCopyPerDerby([bears, other, cats]).map((f) => f.id)).toEqual(['o', 'c']);
        expect(oneCopyPerDerby([cats, bears, other]).map((f) => f.id)).toEqual(['c', 'o']);
        expect(oneCopyPerDerby([bears, other]).map((f) => f.id)).toEqual(['b', 'o']);
    });

    it('can keep the other copy', () => {
        const winner = (a: typeof cats, b: typeof cats) => (b.id === 'b' ? b : a);
        expect(oneCopyPerDerby([cats, bears], winner).map((f) => f.id)).toEqual(['b']);
    });
});

const ourTeams = ['GSCC Tigers', 'GSCC Bulls', 'GSCC ThunderCats', 'GSCC Bears'];

describe('GSCC Derby detection', () => {
    it('finds a game between two of our teams (Game #153, Winter 2026-27)', () => {
        const f = { team: 'GSCC ThunderCats', opponent: 'GSCC Bears' };
        expect(isDerby(f, ourTeams)).toBe(true);
        expect(derbyOpponent(f, ourTeams)).toBe('GSCC Bears');
    });

    it('ignores other clubs that share a team name', () => {
        expect(isDerby({ team: 'GSCC Bulls', opponent: 'Marin Bears' }, ourTeams)).toBe(false);
        expect(isDerby({ team: 'GSCC Tigers', opponent: 'SV Tigers' }, ourTeams)).toBe(false);
        expect(isDerby({ team: 'GSCC Tigers', opponent: 'SF Thunders' }, ourTeams)).toBe(false);
    });

    it('matches across spelling and prefix differences, naming the team as the season does', () => {
        expect(derbyOpponent({ team: 'GSCC Bears', opponent: 'GSCC Thunder Cats' }, ourTeams)).toBe('GSCC ThunderCats');
        expect(derbyOpponent({ team: 'GSCC Bears', opponent: 'thundercats' }, ourTeams)).toBe('GSCC ThunderCats');
        expect(derbyOpponent({ team: 'GSCC Bulls', opponent: 'Golden State CC Tigers' }, ourTeams)).toBe('GSCC Tigers');
    });

    it('is never a derby against itself or with no opponent', () => {
        expect(isDerby({ team: 'GSCC Bears', opponent: 'GSCC Bears' }, ourTeams)).toBe(false);
        expect(isDerby({ team: 'GSCC Bears', opponent: '' }, ourTeams)).toBe(false);
        expect(isDerby({ team: 'GSCC Bears', opponent: 'GSCC Bulls' }, [])).toBe(false);
    });
});

import { mergeDerbyCopies, type PublicFixture } from '../../netlify/functions/_public-schedule';

describe('public schedule: one game per derby', () => {
    const pub = (o: Partial<PublicFixture>): PublicFixture => ({
        id: 'x', seasonId: 's1', seasonName: 'Winter', gameNumber: '153', date: '2027-01-23', time: '12:45 PM',
        team: 'GSCC ThunderCats', opponent: 'GSCC Bears', isHomeTeam: true, venue: 'Ochoa', division: 'PB-D2', ...o,
    });
    const home = pub({ id: 'c' });
    const away = pub({ id: 'b', team: 'GSCC Bears', opponent: 'GSCC ThunderCats', isHomeTeam: false });

    it("keeps the home copy, with the away side's result and Player of the Match when the away side won", () => {
        const merged = mergeDerbyCopies([away, { ...home, result: 'loss' }, pub({ id: 'o', gameNumber: '154', opponent: 'Marin Bears' })]);
        expect(merged.map((f) => f.id)).toEqual(['c', 'o']);

        const [game] = mergeDerbyCopies([{ ...away, result: 'win', playerOfMatch: 'p7', playerOfMatchName: 'Bear Seven' }, home]);
        expect([game.id, game.result, game.playerOfMatchName]).toEqual(['c', 'loss', 'Bear Seven']);
    });

    it('takes a link from either copy', () => {
        const [game] = mergeDerbyCopies([home, { ...away, youtubeVideoUrl: 'https://youtu.be/abc' }]);
        expect(game.youtubeVideoUrl).toBe('https://youtu.be/abc');
    });
});
