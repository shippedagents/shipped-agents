/** Text from outside the desk without direction controls, so it cannot reorder an address or a name shown beside it. */
export const undirected = (text: string) => text.replace(/[؜‎‏‪-‮⁦-⁩]/g, "");
