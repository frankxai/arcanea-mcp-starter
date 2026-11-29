import { bindings, defineConfig, exports } from 'cf/config';

const name = 'cloudflare-remote-mcp-starter';

export default defineConfig({
  worker: {
    name,
    compatibilityDate: '2026-11-29',
    entrypoint: './src/worker.mjs',
    exports: { StarterState: exports.durableObject({ storage: 'sqlite' }) },
    env: { STATE: bindings.durableObject({ worker: name, exportName: 'StarterState' }) },
  },
});
