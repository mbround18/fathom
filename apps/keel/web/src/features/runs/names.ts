/** "Ada", "Ada and Grace", "Ada, Grace and Alan". */
export function names(people: readonly string[]): string {
  return people.length < 2 ? (people[0] ?? '') : `${people.slice(0, -1).join(', ')} and ${people.at(-1) ?? ''}`
}
