import esbuild from "esbuild";
import process from "process";

const prod = process.argv[2] === "production";

// Node.js встроенные модули, которые есть в Electron-окружении Obsidian
const nodeBuiltins = [
  'dns', 'net', 'tls', 'url', 'http', 'https',
  'events', 'stream', 'buffer', 'path', 'fs',
  'crypto', 'os', 'util', 'child_process', 'zlib'
];

esbuild.context({
  entryPoints: ["main.ts"],
  bundle: true,
  external: [
    "obsidian", "electron",
    "@codemirror/autocomplete", "@codemirror/collab",
    "@codemirror/commands", "@codemirror/language",
    "@codemirror/lint", "@codemirror/search",
    "@codemirror/state", "@codemirror/view",
    "@lezer/common", "@lezer/highlight", "@lezer/lr",
    ...nodeBuiltins
  ],
  format: "cjs",
  target: "es2018",
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  outfile: "main.js",
  platform: "node",
})
  .then(context => {
    if (prod) {
      context.rebuild();
      process.exit(0);
    } else {
      context.watch();
    }
  })
  .catch(() => process.exit(1));
