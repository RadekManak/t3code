// Builds the snapshot viewer into ONE self-contained file, `dist/snapshot-viewer.html`: script,
// style and fonts inline, so it opens offline from file://. `<!--T3_SNAPSHOT_SLOT-->` is left
// in it for the server to put a thread's document in. Run after the main build, which empties
// `dist`:  vp build --config vite.snapshot.config.ts
import { THREAD_SNAPSHOT_CSP } from "@t3tools/contracts/threadSnapshot";
import { vite as gtCompiler } from "@generaltranslation/compiler";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite-plus";

import pkg from "./package.json" with { type: "json" };
import { tailwindPlugins } from "./vite/tailwind";

const VIEWER_FILE = "snapshot-viewer.html";

// The same job as vite-plugin-singlefile: fold every emitted chunk and stylesheet into the HTML.
// The page carries its own CSP, so a copy opened from disk is held to the policy the server sends.
function inlineEverything(): Plugin {
  return {
    name: "t3code:snapshot-inline",
    apply: "build",
    enforce: "post",
    transformIndexHtml: {
      order: "post",
      handler: (html) =>
        html.replace(
          "<head>",
          `<head>\n    <meta http-equiv="Content-Security-Policy" content="${THREAD_SNAPSHOT_CSP}" />`,
        ),
    },
    generateBundle(_options, bundle) {
      const page = Object.values(bundle).find(
        (file) => file.type === "asset" && file.fileName === VIEWER_FILE,
      );
      if (!page || page.type !== "asset") throw new Error(`${VIEWER_FILE} was not emitted`);
      let source = String(page.source);
      for (const file of Object.values(bundle)) {
        if (file.type === "chunk" && file.isEntry) {
          // Everything is inlined, so there is nothing to preload; the placeholder Vite would
          // fill with chunk names is left bare and throws.
          const code = file.code
            .replace(/__VITE_PRELOAD__[0-9a-f]{32}/g, "void 0")
            .replace(/<\/script/gi, "<\\/script");
          source = source.replace(
            new RegExp(`<script[^>]*src="[^"]*${file.fileName.split("/").pop()}"[^>]*></script>`),
            () => `<script type="module">${code}</script>`,
          );
          delete bundle[file.fileName];
        }
      }
      for (const file of Object.values(bundle)) {
        if (file.type === "asset" && file.fileName.endsWith(".css")) {
          const css = String(file.source).replace(/<\/style/gi, "<\\/style");
          source = source.replace(
            new RegExp(`<link[^>]*href="[^"]*${file.fileName.split("/").pop()}"[^>]*>`),
            () => `<style>${css}</style>`,
          );
          delete bundle[file.fileName];
        }
      }
      page.source = source;
      // A worker the viewer never starts is emitted as a file of its own, which nothing would load.
      for (const name of Object.keys(bundle)) {
        if (name !== VIEWER_FILE) delete bundle[name];
      }
    },
  };
}

// Code a read-only viewer never reaches but the shared timeline imports: file previews, the
// terminal, sign-in, other languages' strings, project icon lookup, and Shiki's grammars and
// themes (highlighting runs on Pierre's own palettes and lexers; Shiki is only its fallback).
// Stubbed to keep the file small.
const STUBBED_SOURCES = [
  /\/apps\/web\/src\/components\/files\/(PdfViewer|pdfDocument|OfficeViewer|OpenXmlOfficeViewer|BinaryViewer|LargeTextViewer|decodeImagePreview)\./,
  /\/apps\/web\/src\/components\/files\/office\//,
  /\/apps\/web\/src\/components\/files\/OfficeFilePreview/,
  /\/apps\/web\/src\/terminal\//,
  /\/node_modules\/(\.pnpm\/[^/]+\/node_modules\/)?(pdfjs-dist|speech-rule-engine|@clerk|@betteroffice)\//,
  /\/apps\/web\/src\/i18n\/translations\/(?!en\.)[^/]+\.json$/,
  /\/apps\/web\/src\/lib\/lucideIconByName\./,
];
const SHIKI_DATA = /@shikijs\/(langs|themes)\/dist\/(?!index)[^/]+\.mjs$/;
const STUB_ID = "\0t3code-snapshot-stub";

function stubUnreachable(): Plugin {
  return {
    name: "t3code:snapshot-stub",
    enforce: "pre",
    resolveId(id) {
      if (/^@clerk\//.test(id)) return STUB_ID;
      if (/\.worker(\.ts)?(\?.*)?$/.test(id) || /\?worker(&|$)/.test(id)) return STUB_ID;
      return undefined;
    },
    load(id) {
      if (id === STUB_ID) return "export default {};";
      if (SHIKI_DATA.test(id))
        return id.includes("/langs/") ? "export default [];" : "export default {};";
      if (STUBBED_SOURCES.some((pattern) => pattern.test(id))) {
        return id.endsWith(".json") ? "{}" : "export default function Stub() { return null; }";
      }
      return undefined;
    },
  };
}

export default defineConfig({
  root: import.meta.dirname,
  plugins: [
    stubUnreachable(),
    { ...gtCompiler(), apply: "build" },
    react({ compiler: true }),
    tailwindPlugins(false),
    inlineEverything(),
  ],
  assetsInclude: ["**/*.wasm"],
  define: {
    "import.meta.env.VITE_WS_URL": JSON.stringify(""),
    "import.meta.env.VITE_HTTP_URL": JSON.stringify(""),
    "import.meta.env.VITE_T3CODE_RELAY_URL": JSON.stringify(""),
    "import.meta.env.VITE_CLERK_PUBLISHABLE_KEY": JSON.stringify(""),
    "import.meta.env.VITE_CLERK_JWT_TEMPLATE": JSON.stringify(""),
    "import.meta.env.VITE_CLERK_CLI_OAUTH_CLIENT_ID": JSON.stringify(""),
    "import.meta.env.VITE_RELAY_OTLP_TRACES_URL": JSON.stringify(""),
    "import.meta.env.VITE_RELAY_OTLP_TRACES_DATASET": JSON.stringify(""),
    "import.meta.env.VITE_RELAY_OTLP_TRACES_TOKEN": JSON.stringify(""),
    "import.meta.env.VITE_HOSTED_APP_URL": JSON.stringify(""),
    "import.meta.env.VITE_HOSTED_APP_CHANNEL": JSON.stringify(""),
    "import.meta.env.T3CODE_DESKTOP_UPDATE_REPOSITORY": JSON.stringify(""),
    "import.meta.env.VITE_RELEASE_CHANNEL": JSON.stringify(""),
    "import.meta.env.APP_VERSION": JSON.stringify(pkg.version),
  },
  resolve: { tsconfigPaths: true, dedupe: ["react", "react-dom"] },
  build: {
    outDir: "dist",
    // The main build owns `dist` and empties it; this one adds its file beside the app.
    emptyOutDir: false,
    assetsInlineLimit: Number.MAX_SAFE_INTEGER,
    cssCodeSplit: false,
    modulePreload: false,
    chunkSizeWarningLimit: Number.MAX_SAFE_INTEGER,
    rolldownOptions: {
      input: [VIEWER_FILE],
      shimMissingExports: true,
      output: { codeSplitting: false },
    },
  },
});
