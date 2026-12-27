import { build } from "esbuild";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";

const source = resolve("src/pdlc/client.css");
const output = resolve("dist/viewer");
await mkdir(output, { recursive: true });
const frontend = await build({
  entryPoints: ["src/pdlc/client.tsx"],
  outfile: resolve(output, "pdlc.js"), platform: "browser", target: "es2022",
  bundle: true, minify: true, write: false, jsx: "automatic",
  loader: { ".woff2": "dataurl", ".woff": "dataurl", ".svg": "dataurl" },
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
});
const script = frontend.outputFiles.find(file => file.path.endsWith(".js"));
const importedCss = frontend.outputFiles.filter(file => file.path.endsWith(".css")).map(file => file.text).join("\n");
if (!script) throw new Error("PDLC viewer bundle is missing");
const compiled = await postcss([tailwind({ base: process.cwd() })]).process(await readFile(source, "utf8"), { from: source });
const css = await build({
  stdin: { contents: compiled.css + "\n" + importedCss, loader: "css", resolveDir: dirname(source) },
  bundle: true, minify: true, write: false,
  loader: { ".woff2": "dataurl", ".woff": "dataurl", ".svg": "dataurl" },
});
await writeFile(resolve(output, "pdlc.js"), script.contents);
await writeFile(resolve(output, "pdlc.css"), css.outputFiles[0].contents);
