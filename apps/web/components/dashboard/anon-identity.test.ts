import { describe, expect, it } from "vitest";
import { anonName, anonNames } from "./anon-identity";

/**
 * The generated names visitors wear. Two different visitors in one list both
 * read "Wandering Ibis": the names were 16 adjectives by 16 animals, 256 in
 * all, so a list of 50 visitors almost always held a pair. The name space is
 * now large enough that a pair is rare, and a list that still has one tells
 * the two apart with a short tag drawn from each visitor's own id.
 */

/**
 * Visitor-id-shaped strings from a fixed seed (mulberry32), so the test is
 * the same every run.
 */
function ids(count: number): string[] {
  let state = 0x2f6b1d3;
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    let id = "";
    for (let j = 0; j < 4; j += 1) id += next().toString(16).padStart(8, "0");
    out.push(id);
  }
  return out;
}

describe("anonName", () => {
  it("is the same name for the same id, every time", () => {
    for (const id of ids(50)) expect(anonName(id)).toBe(anonName(id));
  });

  it("draws from enough names that a thousand visitors rarely share one", () => {
    const names = new Set(ids(1_000).map(anonName));
    // 256 names could never hold more than 256. Uniform over 4,096 names a
    // thousand ids land on about 887 distinct ones.
    expect(names.size).toBeGreaterThan(850);
  });

  it("pairs two visitors in a list of fifty only now and then", () => {
    // About one list in four at 4,096 names; nearly every list at 256.
    const lists = 200;
    const sample = ids(50 * lists);
    let listsWithAPair = 0;
    for (let list = 0; list < lists; list += 1) {
      const names = sample.slice(list * 50, list * 50 + 50).map(anonName);
      if (new Set(names).size < names.length) listsWithAPair += 1;
    }
    expect(listsWithAPair / lists).toBeLessThan(0.35);
  });
});

describe("anonNames", () => {
  const all = ids(4_000);
  const byName = new Map<string, string[]>();
  for (const id of all) {
    const name = anonName(id);
    byName.set(name, [...(byName.get(name) ?? []), id]);
  }
  const pair = [...byName.values()].find((group) => group.length >= 2);
  if (!pair) throw new Error("the fixture should hold at least one shared name");
  const [first, second] = pair as [string, string];
  const loner = all.find((id) => byName.get(anonName(id))?.length === 1) as string;

  it("tells apart two visitors who share a name in one list", () => {
    const labels = anonNames([first, second, loner]);
    expect(labels.get(first)).not.toBe(labels.get(second));
    expect(labels.get(first)?.startsWith(anonName(first))).toBe(true);
    expect(labels.get(second)?.startsWith(anonName(second))).toBe(true);
  });

  it("leaves a name nobody else in the list has as it is", () => {
    expect(anonNames([first, second, loner]).get(loner)).toBe(anonName(loner));
    expect(anonNames([first, loner]).get(first)).toBe(anonName(first));
  });

  it("gives each visitor the same tag whatever the list's order", () => {
    const forward = anonNames([first, second]);
    const backward = anonNames([second, first]);
    expect(forward.get(first)).toBe(backward.get(first));
    expect(forward.get(second)).toBe(backward.get(second));
  });

  it("does not tag one visitor listed twice", () => {
    expect(anonNames([first, first]).get(first)).toBe(anonName(first));
  });
});
