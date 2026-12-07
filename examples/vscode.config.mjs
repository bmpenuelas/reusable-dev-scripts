import { defineConfig } from 'reusable-dev-scripts'
export default defineConfig({
  version: 1,
  // Keep the actual compile/test recipe local; do not call rds vscode package here.
  vscode: { noDependencies: true, prepare: [['npm', 'run', 'compile']] },
  // `rds release extension --env production` packages once and publishes that file to both registries.
  protectedEnv: { VSCE_PAT: ['vsce'], OVSX_PAT: ['ovsx'] },
  release: { targets: { extension: { kind: 'vscode', bump: 'patch', before: { bump: [{ command: ['npm', 'test'] }] } } } },
})
