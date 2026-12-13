import { lettersAndNumbers, cased, ignorable, lower } from "./project-characters.js";

function characters(ranges) {
  return ranges.trim().split(/\s+/).map(range =>
    range.split("-").map(hex => String.fromCodePoint(parseInt(hex, 16))).join("-")
  ).join("");
}
export const projectCharacters = characters(lettersAndNumbers);
const isCased = new RegExp(`[${characters(cased)}]`, "u");
const isIgnored = new RegExp(`[${characters(ignorable)}]`, "u");
const mapping = new Map(lower.trim().split(/\s+/).map(entry => {
  const [cp, ...result] = entry.split(":").map(hex => parseInt(hex, 16));
  return [String.fromCodePoint(cp), String.fromCodePoint(...result)];
}));

// Default Unicode lowercasing is context-free except for Greek final sigma.
// Node Mobile's built-in lowercase omits even some ordinary one-to-one pairs.
export function projectLowercase(value) {
  if (/^[\x00-\x7f]*$/.test(value)) return value.toLowerCase();
  const chars = Array.from(value);
  function casedNeighbor(i, step) {
    for (let j = i + step; j >= 0 && j < chars.length; j += step) {
      if (!isIgnored.test(chars[j])) return isCased.test(chars[j]);
    }
    return false;
  }
  return chars.map((ch, i) => {
    if (ch === "Σ" && casedNeighbor(i, -1) && !casedNeighbor(i, 1)) return "ς";
    return mapping.get(ch) ?? ch;
  }).join("");
}
