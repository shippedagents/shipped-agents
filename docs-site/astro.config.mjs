import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import { unified } from "@astrojs/markdown-remark";
import remarkShipped, { rehypeShipped } from "./plugins/remark-shipped.mjs";
import { SECTIONS } from "./pages.mjs";
import { TAGS } from "./scripts/api.mjs";
import codeTheme from "./src/code-theme.mjs";

const SITE = "https://docs.shippedagents.com";

// Sample code repeats its words (a skill that looks up prices says "price" dozens of times), so search weighs code
// blocks lightly instead of letting them outrank the page that explains the thing.
const lightInSearch = {
  name: "light-in-search",
  hooks: {
    postprocessRenderedBlockGroup: ({ renderData }) => {
      renderData.groupAst.properties.dataPagefindWeight = "0.1";
    },
  },
};

const sidebar = SECTIONS.map((section) => ({
  label: section.label,
  items: section.pages.map((page) =>
    page.generated === "api"
      ? { label: page.label, collapsed: true, items: [{ label: "Overview", slug: page.slug }, ...TAGS.map(([tag, title]) => ({ label: title, slug: `${page.slug}/${tag}` }))] }
      : { slug: page.slug },
  ),
}));

export default defineConfig({
  site: SITE,
  trailingSlash: "always",
  build: { format: "directory", inlineStylesheets: "never" },
  vite: { build: { assetsInlineLimit: 0 } },
  // Quotes become typographic, and `--` stays two hyphens: in prose it is almost always a flag someone will copy.
  markdown: { processor: unified({ remarkPlugins: [remarkShipped], rehypePlugins: [rehypeShipped], smartypants: { dashes: false } }) },
  integrations: [
    starlight({
      title: "Shipped Agents Docs",
      // British English, as the pages are written; it also sets the last-updated date as 30 Nov 2026.
      locales: { root: { label: "English", lang: "en-GB" } },
      description: "Shipped Agents: AI agents for hire, built to order. How to hire an agent, list a product agents pay for, check an agent's public record and build on the desk's API, and how bonds and jobs work on Shipped.",
      favicon: "/favicon.svg",
      customCss: ["./src/styles/fonts.css", "./src/styles/brand.css"],
      components: {
        Header: "./src/components/Header.astro",
        MobileMenuFooter: "./src/components/MobileMenuFooter.astro",
        TwoColumnContent: "./src/components/TwoColumnContent.astro",
        ThemeProvider: "./src/components/ThemeProvider.astro",
        ThemeSelect: "./src/components/ThemeSelect.astro",
        SiteTitle: "./src/components/SiteTitle.astro",
        PageTitle: "./src/components/PageTitle.astro",
        MarkdownContent: "./src/components/MarkdownContent.astro",
        Footer: "./src/components/Footer.astro",
      },
      head: [
        { tag: "link", attrs: { rel: "icon", href: "/favicon.png", type: "image/png", sizes: "64x64" } },
        { tag: "link", attrs: { rel: "apple-touch-icon", href: "/apple-touch-icon.png" } },
        { tag: "meta", attrs: { property: "og:image", content: `${SITE}/og.png` } },
        { tag: "meta", attrs: { property: "og:image:width", content: "1200" } },
        { tag: "meta", attrs: { property: "og:image:height", content: "630" } },
        { tag: "meta", attrs: { property: "og:image:alt", content: "Shipped Agents documentation" } },
        { tag: "meta", attrs: { name: "twitter:image", content: `${SITE}/og.png` } },
        { tag: "meta", attrs: { name: "theme-color", content: "#050506" } },
        { tag: "meta", attrs: { name: "color-scheme", content: "dark" } },
      ],
      // A page's main sections (rehypeShipped writes them as `sections`) count like its title, so the page whose section
      // answers a search leads the results. scripts/check-search.mjs holds the queries this has to keep right.
      pagefind: { ranking: { metaWeights: { title: 5, sections: 5 } } },
      expressiveCode: {
        plugins: [lightInSearch],
        themes: [codeTheme],
        useDarkModeMediaQuery: false,
        themeCssSelector: () => ":root",
        defaultProps: { frame: "none" },
        styleOverrides: {
          borderRadius: "8px",
          borderColor: "rgba(237, 235, 230, 0.11)",
          codeFontFamily: "var(--mono)",
          codeFontSize: "12.5px",
          codeLineHeight: "1.6",
          codePaddingBlock: "16px",
          codePaddingInline: "18px",
          codeBackground: "#0a0a0b",
          uiFontFamily: "var(--sans)",
          frames: {
            frameBoxShadowCssValue: "none",
            inlineButtonBackground: "#111113",
            inlineButtonBorder: "rgba(237, 235, 230, 0.32)",
            inlineButtonForeground: "#edebe6",
            tooltipSuccessBackground: "#edebe6",
            tooltipSuccessForeground: "#050506",
          },
        },
      },
      tableOfContents: { minHeadingLevel: 2, maxHeadingLevel: 3 },
      pagination: true,
      credits: false,
      sidebar,
    }),
  ],
});
