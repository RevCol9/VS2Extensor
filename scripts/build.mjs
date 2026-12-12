import { context } from 'esbuild';

const watch = process.argv.includes('--watch');
const buildContext = await context({
  entryPoints: ['src/extension.mjs'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  outfile: 'dist/extension.cjs',
  external: ['vscode'],
  sourcemap: true,
  legalComments: 'none',
  logLevel: 'info'
});

if (watch) {
  await buildContext.watch();
  console.log('Watching extension sources...');
} else {
  await buildContext.rebuild();
  await buildContext.dispose();
}
