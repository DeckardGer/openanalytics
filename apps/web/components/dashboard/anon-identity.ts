/**
 * The anonymous identity a D-102 visitor hash wears in the UI — a stable
 * name derived locally, never anything about the person. Shared by the
 * realtime board and the globe so the same hash is the same "Quiet Otter"
 * everywhere it appears.
 *
 * 64 adjectives by 64 animals, 4,096 names. Sixteen by sixteen (256) put two
 * different visitors under one name in almost every list of fifty; at 4,096 a
 * list of fifty holds a pair about one time in four, and `anonNames` tells
 * that pair apart with a short tag drawn from each visitor's own id.
 */

const ADJECTIVES = [
  "Gorgeous", "Quiet", "Brave", "Silent", "Amber", "Lucky", "Swift", "Calm",
  "Golden", "Misty", "Bold", "Gentle", "Vivid", "Mellow", "Nimble", "Wandering",
  "Bright", "Clever", "Curious", "Daring", "Eager", "Fearless", "Frosty", "Glad",
  "Hidden", "Humble", "Jolly", "Keen", "Lively", "Lunar", "Merry", "Noble",
  "Patient", "Placid", "Polar", "Proud", "Rapid", "Rustic", "Sandy", "Scarlet",
  "Serene", "Shy", "Sleepy", "Smoky", "Snowy", "Solar", "Spry", "Steady",
  "Stormy", "Sunny", "Tidy", "Tiny", "Velvet", "Wild", "Windy", "Wise",
  "Witty", "Zesty", "Cosmic", "Dusky", "Hazel", "Ivory", "Jade", "Russet",
];
const ANIMALS = [
  "Wolf", "Falcon", "Otter", "Heron", "Lynx", "Marten", "Fox", "Ibis",
  "Puffin", "Badger", "Crane", "Stoat", "Osprey", "Dormouse", "Kestrel", "Seal",
  "Alpaca", "Beaver", "Bison", "Condor", "Cougar", "Coyote", "Egret", "Elk",
  "Ferret", "Finch", "Gecko", "Gazelle", "Hare", "Hedgehog", "Ibex", "Jackal",
  "Jay", "Koala", "Lark", "Lemur", "Magpie", "Marmot", "Mink", "Moose",
  "Newt", "Ocelot", "Owl", "Panda", "Pelican", "Penguin", "Plover", "Quail",
  "Raven", "Robin", "Salmon", "Sparrow", "Swan", "Tapir", "Tern", "Toucan",
  "Turtle", "Vole", "Walrus", "Weasel", "Wren", "Yak", "Zebra", "Bobcat",
];

/** Small stable hash — same visitor hash, same name, purely locally. */
export function hashCode(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash * 31 + value.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

/**
 * FNV-1a with a final avalanche, unsigned. `hashCode` above leaves its low
 * bits poorly mixed for ids that differ only near the end, which is fine for
 * an avatar seed and not for picking one of 4,096 names evenly.
 */
function mix(value: string, seed: number): number {
  let hash = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

export function anonName(visitorHash: string): string {
  const code = mix(visitorHash, 0);
  return `${ADJECTIVES[code % ADJECTIVES.length]} ${ANIMALS[(code >>> 6) % ANIMALS.length]}`;
}

/** A short tag from the id alone (two letters or digits), for telling two namesakes apart. */
function anonTag(visitorHash: string): string {
  return (mix(visitorHash, 0x9e3779b9) % 1_296).toString(36).toUpperCase().padStart(2, "0");
}

/**
 * The names a list of visitors shows, by id. A name only this visitor has in
 * the list is its plain `anonName`; two or more different visitors who share
 * one each get their own tag after it ("Wandering Ibis · K3"). The tag comes
 * from the id, never from the position, so a visitor wears the same one
 * whatever the order and on every refresh of the list.
 */
export function anonNames(visitorHashes: Iterable<string>): Map<string, string> {
  const owners = new Map<string, Set<string>>();
  for (const id of visitorHashes) {
    const name = anonName(id);
    const set = owners.get(name);
    if (set) set.add(id);
    else owners.set(name, new Set([id]));
  }
  const labels = new Map<string, string>();
  for (const [name, set] of owners) {
    for (const id of set) {
      labels.set(id, set.size > 1 ? `${name} · ${anonTag(id)}` : name);
    }
  }
  return labels;
}
