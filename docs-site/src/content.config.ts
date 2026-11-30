import { defineCollection } from "astro:content";
import { z } from "astro/zod";
import { docsLoader } from "@astrojs/starlight/loaders";
import { docsSchema } from "@astrojs/starlight/schema";

// `kind` is the page's role (Tutorial, How-to, Explanation, Reference); `source` the repository file it is built from.
const extend = z.object({ kind: z.string().optional(), source: z.string().optional() });

export const collections = { docs: defineCollection({ loader: docsLoader(), schema: docsSchema({ extend }) }) };
