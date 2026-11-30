// Code on the app's dark card stock: white text, gold strings, and four quiet tints for the rest, each at least 7:1
// on #0a0a0b. Comments step back to the brand's grey.
const c = { ink: "#edebe6", muted: "#a9a7a1", comment: "#8d8b86", gold: "#daba91", keyword: "#e4a98f", fn: "#a3c6dc", value: "#c3b3e6", key: "#b0cfa6" };

export default {
  name: "shipped-dark",
  type: "dark",
  colors: {
    "editor.background": "#0a0a0b",
    "editor.foreground": c.ink,
    "editor.selectionBackground": "#2a2a2c",
    "editorLineNumber.foreground": "#807e79",
  },
  tokenColors: [
    { settings: { foreground: c.ink } },
    { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: c.comment, fontStyle: "italic" } },
    { scope: ["string", "string.template", "punctuation.definition.string"], settings: { foreground: c.gold } },
    { scope: ["keyword", "storage", "storage.type", "storage.modifier", "keyword.control", "keyword.operator.new", "keyword.operator.expression", "variable.language"], settings: { foreground: c.keyword } },
    { scope: ["entity.name.function", "support.function", "meta.function-call entity.name.function", "entity.name.command", "support.function.builtin"], settings: { foreground: c.fn } },
    { scope: ["entity.name.type", "entity.name.class", "support.type", "support.class", "entity.other.inherited-class"], settings: { foreground: c.fn } },
    { scope: ["constant.numeric", "constant.language", "constant.character", "constant.other", "constant.other.option", "variable.other.constant", "support.constant"], settings: { foreground: c.value } },
    { scope: ["support.type.property-name", "meta.object-literal.key", "variable.other.property", "meta.property-name", "entity.other.attribute-name", "support.type.property-name.json"], settings: { foreground: c.key } },
    { scope: ["entity.name.tag", "punctuation.definition.tag"], settings: { foreground: c.keyword } },
    { scope: ["punctuation", "meta.brace", "keyword.operator", "punctuation.separator", "punctuation.terminator"], settings: { foreground: c.muted } },
    { scope: ["variable.parameter", "variable.other", "variable"], settings: { foreground: c.ink } },
    { scope: ["markup.inserted"], settings: { foreground: c.key } },
    { scope: ["markup.deleted"], settings: { foreground: c.keyword } },
  ],
};
