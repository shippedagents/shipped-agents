import { defineCollection } from "astro:content";
import { z } from "astro/zod";
import { docsLoader, i18nLoader } from "@astrojs/starlight/loaders";
import { docsSchema, i18nSchema } from "@astrojs/starlight/schema";

// `kind` is the page's role (Tutorial, How-to, Explanation, Reference); `source` the repository file it is built from.
const extend = z.object({ kind: z.string().optional(), source: z.string().optional() });

// i18n/en-GB.json overrides interface strings for the site's one locale. It is empty, so Starlight's English applies.
export const collections = {
  docs: defineCollection({ loader: docsLoader(), schema: docsSchema({ extend }) }),
  i18n: defineCollection({ loader: i18nLoader(), schema: i18nSchema() }),
};
