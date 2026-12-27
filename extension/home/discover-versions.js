// @ts-check

import { sharingStateFromCount } from './discover-model.js';

// why optional: older cards have no sharing count or version history.
/** @typedef {import('./discover-model.js').DwebApp & {
 *   peopleSharing?:number|null, sharedAt?:number|null, changes?:string,
 *   basedOn?:{publisher:string, dwappId:string, versionId:string|null}|null
 * }} HeardApp */
/** @typedef {{lead:HeardApp, others:HeardApp[], bestSharing:number|null, busiest:{app:HeardApp, count:number}|null}} Family */
/** @typedef {'name'|'maker'|'sharing'|'size'|'updated'} SortColumn */
/** A maker as the list names it: a saved name, or only the short key. @typedef {{name:string|null, key:string}} MakerLabel */

/** @param {HeardApp} app @param {Map<string, HeardApp>} heard */
const familyKey = (app, heard) => {
  const path = [];
  let id = app.dwapp_id;
  // why bounded: makers supply these links. A cycle has no original, so
  // every entry into it must choose the same key.
  while (id && path.length < 8) {
    const link = heard.get(id)?.basedOn;
    // why both fields: a maker can claim any app id. Join only the app that the named publisher signed.
    const next = link && heard.get(link.dwappId)?.publisher === link.publisher ? link.dwappId : null;
    if (!next) break;
    path.push(id);
    const loop = path.indexOf(next);
    if (loop !== -1) return path.slice(loop).sort()[0];
    id = next;
  }
  return id;
};

/** @param {HeardApp[]} apps @returns {Family[]} */
export const groupVersions = (apps) => {
  /** @type {Map<string, HeardApp>} */ const heard = new Map();
  for (const app of apps) if (app.dwapp_id) heard.set(app.dwapp_id, app);
  /** @type {Map<string | HeardApp, HeardApp[]>} */ const groups = new Map();
  for (const app of apps) {
    const key = familyKey(app, heard) ?? app;
    const group = groups.get(key) ?? [];
    group.push(app);
    groups.set(key, group);
  }
  // why index by lead: a version can precede its original in explore order.
  /** @type {Map<HeardApp, Family>} */ const families = new Map();
  for (const members of groups.values()) {
    members.sort((a, b) => (b.peopleSharing ?? -1) - (a.peopleSharing ?? -1)
      || (a.name ?? '').localeCompare(b.name ?? ''));
    const top = members[0];
    const lead = members.find(app => !app.basedOn) ?? top;
    const bestSharing = top.peopleSharing ?? null;
    const busiest = bestSharing != null && lead.peopleSharing != null && bestSharing > lead.peopleSharing
      ? { app: top, count: bestSharing } : null;
    families.set(lead, { lead, others: members.filter(app => app !== lead), bestSharing, busiest });
  }
  return apps.flatMap(app => families.get(app) ?? []);
};

/** Another version of the family has people who share it. @param {Family|null|undefined} family @param {HeardApp} app */
export const otherShared = (family, app) => !!family
  && [family.lead, ...family.others].some(other => other !== app && (other.peopleSharing ?? 0) > 0);

// why names before keys: a saved name is a word the user chose, and a key is
// not. A maker with no label goes last in both directions, as an unknown value does.
/** @param {MakerLabel|null} a @param {MakerLabel|null} b @param {number} direction */
const compareMakers = (a, b, direction) => {
  if (!a || !b) return Number(!a) - Number(!b);
  if (!a.name !== !b.name) return direction * (Number(!a.name) - Number(!b.name));
  return direction * ((a.name ?? '').localeCompare(b.name ?? '') || a.key.localeCompare(b.key));
};

/**
 * `makerOf` names the maker of a lead app for the Made by sort.
 * @param {Family[]} families @param {SortColumn} [column] @param {boolean} [descending]
 * @param {(app:HeardApp)=>MakerLabel|null} [makerOf]
 */
export const sortFamilies = (families, column = 'sharing', descending = true, makerOf = () => null) => {
  const direction = descending ? -1 : 1;
  /** @param {Family} family */
  const value = ({ lead, bestSharing }) => column === 'sharing' ? bestSharing : column === 'size' ? lead.size : lead.sharedAt;
  return [...families].sort((a, b) => {
    if (column === 'name') return direction * (a.lead.name ?? '').localeCompare(b.lead.name ?? '');
    if (column === 'maker') return compareMakers(makerOf(a.lead), makerOf(b.lead), direction);
    const left = value(a);
    const right = value(b);
    // why last in both directions: an unknown value is not zero.
    return left == null || right == null ? Number(left == null) - Number(right == null) : direction * (left - right);
  });
};

/**
 * The text of a People sharing cell in the list. Never blank, never "0",
 * never "Unavailable".
 * @param {{state?:import('./discover-model.js').SharingState|null, count?:number|null, builtIn?:boolean}} cell
 * @returns {string}
 */
export const sharingWords = ({ state, count, builtIn = false }) => {
  if (builtIn) return 'Built in';
  const resolved = state ?? sharingStateFromCount(count);
  if (resolved.kind === 'count') return String(resolved.count);
  if (resolved.kind === 'zero') return 'Nobody sharing now';
  if (resolved.kind === 'checking') return 'Checking';
  return 'Could not check';
};

/** @param {number|null|undefined} sharedAt @param {number} now */
export const sharedWhen = (sharedAt, now) => {
  if (sharedAt == null || !Number.isFinite(sharedAt) || sharedAt > now) return null;
  // why local dates: a share just before midnight was yesterday.
  /** @param {Date} date */
  const day = date => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const days = (day(new Date(now)) - day(new Date(sharedAt))) / 86400000;
  if (!Number.isFinite(days)) return null;
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 14) return `${days} days ago`;
  return days < 60 ? `${Math.round(days / 7)} weeks ago` : `${Math.round(days / 30)} months ago`;
};
