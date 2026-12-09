// Bundles the extension, the CLI and the Claude Code hook into dist/.
// Modeled on microsoft/vscode-extension-samples/esbuild-sample.
//   node esbuild.js               development build (source maps)
//   node esbuild.js --production  minified, no source maps
//   node esbuild.js --watch       rebuild on change
const fs = require('node:fs');
const esbuild = require('esbuild');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

const ENTRY_POINTS = [
  { in: 'src/extension/extension.ts', out: 'extension', executable: false },
  { in: 'src/cli/index.ts', out: 'cli', executable: true },
  { in: 'src/claude-hook/index.ts', out: 'claude-hook', executable: true },
];

/** Prints errors in the format the $esbuild-watch problem matcher reads, and marks CLIs executable. */
const reporterPlugin = {
  name: 'reporter',
  setup(build) {
    build.onStart(() => console.log('[watch] build started'));
    build.onEnd((result) => {
      for (const { text, location } of result.errors) {
        console.error(`✘ [ERROR] ${text}`);
        if (location) console.error(`    ${location.file}:${location.line}:${location.column}:`);
      }
      if (result.errors.length === 0) {
        for (const entry of ENTRY_POINTS.filter((e) => e.executable))
          fs.chmodSync(`dist/${entry.out}.js`, 0o755);
      }
      console.log('[watch] build finished');
    });
  },
};

async function main() {
  const ctx = await esbuild.context({
    entryPoints: ENTRY_POINTS.map(({ in: input, out }) => ({ in: input, out })),
    outdir: 'dist',
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node18',
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    external: ['vscode'],
    logLevel: 'silent',
    plugins: [reporterPlugin],
  });
  if (watch) {
    await ctx.watch();
  } else {
    await ctx.rebuild();
    await ctx.dispose();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
