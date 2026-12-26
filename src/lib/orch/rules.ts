// The tenant's rules for who must confirm the plans of a state with a passkey, beside the settings that hold them
// (see config.ts): what a plan still needs, and why a confirmation does not count.

import { pathGlob } from "../glob";
import type { ConfirmationRule } from "./config";

/** Someone who confirms a plan. */
export interface Person {
  /** The GitHub account of the passkey, or null when it belongs to none. */
  account: { id: number; login: string } | null;
  /** The entries of the rules' from lists that the account is, or is a member of. */
  from: string[];
  /** Whether the account opened the pull request or pushed to its branch; also set when that is not known. */
  author: boolean;
}

/** What a rule still needs of a plan. */
export interface Need {
  rule: ConfirmationRule;
  /** The accounts that count for it, by login. */
  by: string[];
}

/** The rules that a state's plans must meet. */
export function rulesFor(rules: ConfirmationRule[] | undefined, state: string): ConfirmationRule[] {
  return (rules ?? []).filter((r) => r.states.some((g) => pathGlob(g).test(state)));
}

function counts(r: ConfirmationRule, p: Person): boolean {
  return p.account !== null && (r.author || !p.author) && (!r.from.length || r.from.some((f) => p.from.includes(f)));
}

/** The rules that are not met by these people, each with those who count for it. An account counts once, whatever passkeys it has. */
export function unmet(rules: ConfirmationRule[], people: Person[]): Need[] {
  return rules
    .map((rule) => ({ rule, by: [...new Map(people.filter((p) => counts(rule, p)).map((p) => [p.account!.id, p.account!.login])).values()] }))
    .filter(({ rule, by }) => by.length < rule.people);
}

/** Whether a plan under these rules is confirmed. Without rules, any passkey confirms it. */
export const isConfirmed = (rules: ConfirmationRule[], people: Person[]): boolean => (rules.length ? !unmet(rules, people).length : people.length > 0);

/**
 * Why a person's confirmation adds nothing to those that a plan under these rules has, or null when it does. unsure
 * says why it is not known who pushed, when that is so.
 */
export function refusal(rules: ConfirmationRule[], people: Person[], p: Person, unsure: string | null): string | null {
  if (!rules.length) return null;
  if (!p.account) return "this passkey belongs to no GitHub account; link it to yours with `tofugraph passkeys link`";
  const who = `@${p.account.login}`;
  const open = unmet(rules, people);
  if (open.some(({ rule }) => counts(rule, p) && !people.some((x) => x.account?.id === p.account!.id && counts(rule, x)))) return null;
  if (open.some(({ rule }) => counts(rule, p))) return `${who} confirmed it already, and someone else must`;
  const from = [...new Set(open.flatMap(({ rule }) => (rule.from.some((f) => p.from.includes(f)) ? [] : rule.from)))];
  if (from.length) return `${who} is not ${either(from.map((f) => (f.includes("/") ? `in ${f}` : f)))}`;
  return unsure ?? `${who} opened this pull request or pushed to its branch`;
}

const either = (xs: string[]) => (xs.length < 2 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} or ${xs.at(-1)}`);

/** What a plan still needs, in words. */
export function needText({ rule, by }: Need): string {
  const left = rule.people - by.length;
  const more = by.length ? " more" : "";
  const many = left === 1 ? `One${more}` : `${left}${more}`;
  const teams = rule.from.some((f) => f.includes("/"));
  const who =
    !rule.from.length || teams
      ? `${many} ${left === 1 ? "person" : "people"}${teams ? ` from ${either(rule.from)}` : ""}`
      : rule.from.length === 1
        ? rule.from[0]!
        : `${many} of ${rule.from.slice(0, -1).join(", ")} and ${rule.from.at(-1)}`;
  return `${by.length} of ${rule.people} confirmed${by.length ? `, by ${by.map((l) => `@${l}`).join(" and ")}` : ""}. ${who} must confirm.${
    rule.author ? "" : " Whoever opened this pull request or pushed to its branch does not count."
  }`;
}
