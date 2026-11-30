/** A count and the noun that agrees with it: "1 minute", "2 minutes". */
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
