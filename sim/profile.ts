// The rates that shape a simulated month. They live in profile.json so they change without code edits.
import raw from "./profile.json";

export interface Role {
  createsPerActiveDay: number;
  activeProbability?: number; // chance a working day is active (default 1)
  dormantAfterDay?: number; // no activity from this day on
  burstDays?: number; // active for this many working days, then idle for gapDays (replaces activeProbability)
  gapDays?: number;
}

// Machine B works on a few projects on every nth working day, after machine A's sessions.
export interface MachineBProfile {
  projectsMin: number;
  projectsMax: number;
  everyNthWorkingDay: number;
  sessionOffsetSec: number; // seconds after the day's start
  projectProbability: number; // chance a chosen project is worked on a B day
  createsPerSession: number; // mean creates per project and B day
  doctorEveryBDays: number;
}

export interface Profile {
  workingWeekdays: number[]; // UTC weekday numbers, Sunday is 0
  budgetMinutes: number;
  costGrowthFactor: number; // applied to measured costs: threads accumulate, so calls slow down
  sessionsPerActiveDay: number;
  closeRate: number; // chance a created thread is closed later
  closeWindow: number; // a close picks among this many of the oldest open threads
  illegalShare: number; // chance a close, reparent or blocker change is followed by one marrow must refuse
  minThreadsPerProject: number; // the end-of-run check fails below this for a project that had creates planned
  parentOnCreate: number;
  blockerOnCreate: number;
  bodyOnCreate: number;
  reparentPerCreate: number;
  renamePerCreate: number;
  blockerChangePerCreate: number;
  bodyEditPerCreate: number; // hand edit of a thread body
  plansPerWeek: [number, number]; // inclusive range per project
  doctorEveryDays: number;
  refreshEveryDays: number;
  machineB: MachineBProfile;
  roles: Record<string, Role>;
  projectRoles: string[]; // one role per project, assigned by seed
}

export function validateProfile(p: Profile): Profile {
  if (p.projectRoles.length === 0) throw new Error("profile: projectRoles is empty");
  for (const r of p.projectRoles) if (!p.roles[r]) throw new Error(`profile: unknown role ${r}`);
  if (p.sessionsPerActiveDay < 1) throw new Error("profile: sessionsPerActiveDay must be at least 1");
  if (!(p.illegalShare >= 0 && p.illegalShare <= 1)) throw new Error("profile: illegalShare must be between 0 and 1");
  if (!(p.minThreadsPerProject >= 0)) throw new Error("profile: minThreadsPerProject must be at least 0");
  const b = p.machineB;
  if (!b || !(b.projectsMin >= 1 && b.projectsMax >= b.projectsMin)) throw new Error("profile: machineB projectsMin/projectsMax are invalid");
  if (!(b.everyNthWorkingDay >= 1) || !(b.doctorEveryBDays >= 1)) throw new Error("profile: machineB everyNthWorkingDay and doctorEveryBDays must be at least 1");
  return p;
}

export const DEFAULT_PROFILE: Profile = validateProfile(raw as unknown as Profile);

// The creation-related rates scaled by one factor; counts of syncs, status, doctor and refresh stay.
export function scaled(p: Profile, factor: number): Profile {
  const roles = Object.fromEntries(Object.entries(p.roles).map(([k, r]) => [k, { ...r, createsPerActiveDay: r.createsPerActiveDay * factor }]));
  return { ...p, roles, machineB: { ...p.machineB, createsPerSession: p.machineB.createsPerSession * factor } };
}
