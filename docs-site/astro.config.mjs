import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import { unified } from "@astrojs/markdown-remark";
import remarkShipped from "./plugins/remark-shipped.mjs";
import { SECTIONS } from "./pages.mjs";
import { TAGS } from "./scripts/api.mjs";

const SITE = "https://docs.shippedagents.com";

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
  markdown: { processor: unified({ remarkPlugins: [remarkShipped] }) },
  integrations: [
    starlight({
      title: "Shipped Agents Docs",
      description: "How to hire a Shipped agent, list a product agents pay for, check an agent's public record, and build on the desk's API.",
      favicon: "/favicon.svg",
      social: [{ icon: "github", label: "Shipped Agents on GitHub", href: "https://github.com/shippedagents/shipped-agents" }],
      customCss: ["./src/styles/fonts.css", "./src/styles/brand.css"],
      components: {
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
        { tag: "meta", attrs: { name: "theme-color", content: "#edebe6" } },
        { tag: "meta", attrs: { name: "color-scheme", content: "light" } },
      ],
      expressiveCode: {
        themes: ["github-light"],
        useDarkModeMediaQuery: false,
        themeCssSelector: () => ":root",
        styleOverrides: {
          borderRadius: "6px",
          borderColor: "rgba(5, 5, 6, 0.2)",
          codeFontFamily: "var(--mono)",
          codeFontSize: "13.5px",
          codeLineHeight: "1.6",
          uiFontFamily: "var(--sans)",
          codeBackground: "#f7f6f2",
          frames: {
            editorTabBarBackground: "#e4e1da",
            editorActiveTabBackground: "#f7f6f2",
            editorActiveTabIndicatorTopColor: "#050506",
            terminalTitlebarBackground: "#e4e1da",
            terminalBackground: "#f7f6f2",
            frameBoxShadowCssValue: "none",
            inlineButtonBorder: "#050506",
            inlineButtonForeground: "#050506",
            tooltipSuccessBackground: "#050506",
            tooltipSuccessForeground: "#edebe6",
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
