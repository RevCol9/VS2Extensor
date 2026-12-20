import { context } from 'esbuild';

const watch = process.argv.includes('--watch');
const buildContexts = await Promise.all([
  context({
    entryPoints: ['src/extension.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    outfile: 'dist/extension.cjs',
    external: ['vscode'],
    sourcemap: true,
    legalComments: 'none',
    logLevel: 'info'
  }),
  context({
    entryPoints: ['src/worker/scan-worker.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    outfile: 'dist/scan-worker.cjs',
    sourcemap: true,
    legalComments: 'none',
    logLevel: 'info'
  }),
  context({
    entryPoints: ['src/worker/collaboration-worker.ts', 'src/worker/pairing-worker.ts', 'src/worker/context-mcp.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    outdir: 'dist',
    outExtension: { '.js': '.cjs' },
    sourcemap: true,
    legalComments: 'none',
    logLevel: 'info'
  })
]);

if (watch) {
  await Promise.all(buildContexts.map(buildContext => buildContext.watch()));
  console.log('Watching extension and worker sources...');
} else {
  await Promise.all(buildContexts.map(buildContext => buildContext.rebuild()));
  await Promise.all(buildContexts.map(buildContext => buildContext.dispose()));
}
