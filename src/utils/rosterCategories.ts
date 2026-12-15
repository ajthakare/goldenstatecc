import type { CoreRosterAssignment } from '../types/player';

export type AvailabilityCategory = 'coreTied' | 'nonCoreTied';

export interface CategorizedAvailabilityCounts {
  available: number;
  unavailable: number;
  noResponse: number;
  coreTiedAvailable: number;
  nonCoreTiedAvailable: number;
}

/**
 * A player belongs to "Core & Tied" if they are marked either Core or Tied on
 * that team's roster for the fixture's season. Everyone else who marks
 * available belongs to "Non-Core Tied".
 */
export function isCoreOrTied(
  assignment?: Pick<CoreRosterAssignment, 'isCore' | 'isTied'> | null
): boolean {
  return Boolean(assignment?.isCore || assignment?.isTied);
}

export function getAvailabilityCategory(
  assignment?: Pick<CoreRosterAssignment, 'isCore' | 'isTied'> | null
): AvailabilityCategory {
  return isCoreOrTied(assignment) ? 'coreTied' : 'nonCoreTied';
}

export function isTeamLeadership(
  assignment?: Pick<CoreRosterAssignment, 'isCaptain' | 'isViceCaptain'> | null
): boolean {
  return Boolean(assignment?.isCaptain || assignment?.isViceCaptain);
}

export function countCategorizedAvailability(
  playerAvailability: Array<{ playerId: string; wasAvailable?: boolean }>,
  teamRosterByPlayerId: Map<string, Pick<CoreRosterAssignment, 'isCore' | 'isTied'>>
): CategorizedAvailabilityCounts {
  return playerAvailability.reduce<CategorizedAvailabilityCounts>(
    (counts, pa) => {
      if (pa.wasAvailable === true) {
        counts.available++;
        if (isCoreOrTied(teamRosterByPlayerId.get(pa.playerId))) {
          counts.coreTiedAvailable++;
        } else {
          counts.nonCoreTiedAvailable++;
        }
      } else if (pa.wasAvailable === false) {
        counts.unavailable++;
      } else {
        counts.noResponse++;
      }
      return counts;
    },
    {
      available: 0,
      unavailable: 0,
      noResponse: 0,
      coreTiedAvailable: 0,
      nonCoreTiedAvailable: 0,
    }
  );
}
