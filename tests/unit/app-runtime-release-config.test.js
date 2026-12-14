const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '../..');
const workflow = fs.readFileSync(path.join(root, '.github/workflows/app-runtime-production.yml'), 'utf8').replace(/\r\n/g, '\n');
for (const resource of ['runtime_worker', 'runtime_pages', 'guardian_worker', 'main_pages']) {
  const expectedDefault = resource.startsWith('runtime') ? 'true' : 'false';
  assert(new RegExp(`deploy_${resource}:\\s+description:[^\\n]+\\s+type: boolean\\s+default: ${expectedDefault}`).test(workflow));
  assert(workflow.includes(`if: inputs.deploy_${resource}`));
}
assert(workflow.includes("if: github.ref == 'refs/heads/master'"));
assert(workflow.includes("ref: '${{ github.sha }}'"));
assert(workflow.includes('cancel-in-progress: false'));
assert(workflow.includes('environment: production'));
assert(workflow.includes('vars.CLOUDFLARE_ACCOUNT_ID'));
assert(workflow.includes('actions: read'));
assert(workflow.indexOf('Missing production CLOUDFLARE_API_TOKEN') < workflow.indexOf('- run: npm ci'));
assert(workflow.includes('test "$GITHUB_SHA" = "$(git rev-parse origin/master)"'));
assert(workflow.includes("require_successful_workflow app-runtime.yml 'App Runtime'"));
assert(workflow.includes("require_successful_workflow app-runtime-guardian-integration.yml 'Guardian integration'"));
assert(workflow.includes("require_successful_workflow app-runtime-main-console.yml 'Main console'"));
assert(!workflow.includes('npm test --prefix app-runtime-management/backend'));
assert(!workflow.includes('npm run typecheck --prefix app-runtime-management/backend'));
assert(workflow.includes('Runtime Worker smoke'));
assert(workflow.includes('Runtime Pages smoke'));
assert(workflow.includes('Guardian fail-closed smoke'));
assert(workflow.includes('Main Pages smoke'));
assert(workflow.includes('node tools/check-release-resource.js'));
assert(/name: Release manifest\s+if: \$\{\{ always\(\) \}\}/.test(workflow));
assert(/uses: actions\/upload-artifact@v4\s+if: \$\{\{ always\(\) \}\}/.test(workflow));
const manifestSteps = workflow.slice(workflow.indexOf('- name: Release manifest'));
assert(manifestSteps.indexOf('node tools/write-app-runtime-release-manifest.js') < manifestSteps.indexOf('npx --no-install wrangler'));
const bootstrap = workflow.indexOf('- name: Runtime RPC bootstrap');
const guardian = workflow.indexOf('- name: Guardian Worker');
const runtime = workflow.indexOf('- name: Runtime Worker');
assert(bootstrap > 0 && bootstrap < guardian && guardian < runtime);
assert(runtime < workflow.indexOf('- name: Runtime Pages'));
assert(workflow.includes('if: inputs.bootstrap_computer_usage_rpc && inputs.deploy_runtime_worker && inputs.deploy_guardian_worker'));
assert(/bootstrap_computer_usage_rpc:\s+description:[^\n]+\s+type: boolean\s+default: false/.test(workflow));
assert(workflow.includes('"$BOOTSTRAP_COMPUTER_USAGE_RPC" == true && "$DEPLOY_BOTH_WORKERS" != true'));
const bootstrapCode = workflow.match(/node - <<'NODE'\n([\s\S]*?)\n\s*NODE/)[1];
let bootstrapConfig;
require('vm').runInNewContext(bootstrapCode, {
  require: name => name === 'fs' ? {
    readFileSync: () => JSON.stringify({ main: 'src/index.ts', $schema: 'schema.json',
      services: [{ binding: 'GUARDIAN_COMPUTER_USAGE' }, { binding: 'OTHER_EXISTING_BINDING' }],
      d1_databases: [{ binding: 'RUNTIME_DB', migrations_dir: 'migrations' }],
      r2_buckets: [{ binding: 'RELEASES' }], vars: { EXISTING: 'preserved' } }),
    writeFileSync: (_, value) => { bootstrapConfig = JSON.parse(value); },
  } : require(name),
  process: { env: { RUNNER_TEMP: os.tmpdir() } },
});
assert.deepEqual(bootstrapConfig.services, [{ binding: 'OTHER_EXISTING_BINDING' }]);
assert.equal(bootstrapConfig.vars.EXISTING, 'preserved');
assert.equal(bootstrapConfig.r2_buckets[0].binding, 'RELEASES');
assert.equal(bootstrapConfig.d1_databases[0].binding, 'RUNTIME_DB');
assert(path.isAbsolute(bootstrapConfig.main));
assert(path.isAbsolute(bootstrapConfig.d1_databases[0].migrations_dir));
assert(workflow.includes("default: ''"));
assert(workflow.includes('if [ "$actual" != "$EXPECTED_RUNTIME_MIGRATIONS" ]'));
assert(workflow.includes('[ "$APPLY_RUNTIME_MIGRATIONS" != true ]'));
assert(workflow.includes('APPLIED_RUNTIME_MIGRATIONS: ${{ steps.migrations.outputs.applied }}'));
const vm = require('vm');
const hotfixGuard = workflow.match(/node -e '\s*(const e = process\.env;[\s\S]*?)\n\s*'/)[1];
const approved = { DEFER_MACOS_HOTFIX: 'true', HOTFIX_WORKER_ONLY: 'true', APPLY_RUNTIME_MIGRATIONS: 'false',
  ACTUAL_PENDING: '0011_runtime_uninstall_operations.sql', HOTFIX_BACKEND_TREE: '4d2f53b0fd0bea05da2a6afc6fbbf07dd2ad2bbb' };
const guard = (overrides = {}) => vm.runInNewContext(hotfixGuard, { process: { env: { ...approved, ...overrides }, exit() { throw new Error('blocked'); } }, console: { error() {} } });
guard();
guard({ HOTFIX_BACKEND_TREE: '20f790cb73feeef9d20852ff46edc0a6fec34b8f' });
for (const overrides of [{ DEFER_MACOS_HOTFIX: 'false' }, { HOTFIX_WORKER_ONLY: 'false' }, { APPLY_RUNTIME_MIGRATIONS: 'true' },
  { ACTUAL_PENDING: '0011_runtime_uninstall_operations.sql,0012_unknown.sql' }, { HOTFIX_BACKEND_TREE: 'different' }]) {
  assert.throws(() => guard(overrides), /blocked/);
}
assert(workflow.includes('if [ -n "$actual" ] && [ "$APPLY_RUNTIME_MIGRATIONS" = true ]; then'));

assert(/prepare_shared_access_shadow:\s+description:[^\n]+\s+type: boolean\s+default: false/.test(workflow));
assert(workflow.includes('"$PREPARE_SHARED_ACCESS_SHADOW" == true && "$DEPLOY_BOTH_WORKERS" != true'));
assert(workflow.indexOf('D-114 source proof preflight') < workflow.indexOf('- name: Runtime migrations'));
assert(workflow.includes('--var SHARED_WEB_CONTRIBUTIONS_ENABLED:true --var SHARED_ACCESS_EXECUTION_ENABLED:false'));
assert(!workflow.includes('--var SHARED_ACCESS_EXECUTION_ENABLED:true'));
assert(workflow.includes("[ \"$actual\" != '033_shared_web_contributions_v1.sql' ]"));
assert(workflow.includes('APPLIED_GUARDIAN_MIGRATIONS: ${{ steps.effective_web_storage.outputs.applied || steps.blacklist_rest_storage.outputs.applied || steps.shared_web_storage.outputs.applied }}'));
const sharedStorageStep = workflow.slice(workflow.indexOf('id: shared_web_storage'));
const derivedStorageCode = sharedStorageStep.match(/node - <<'NODE_SHARED_STORAGE'\n([\s\S]*?)\n\s*NODE_SHARED_STORAGE/)[1];
const writes = new Map(), copies = [];
const runStorage = toml => vm.runInNewContext(derivedStorageCode, {
  require: name => name === 'fs' ? { readFileSync: () => toml, mkdirSync() {},
    copyFileSync: (from, to) => copies.push([from, to]), writeFileSync: (file, value) => writes.set(file, value) } : require(name),
  process: { env: { RUNNER_TEMP: os.tmpdir() } },
});
const guardianConfig = fs.readFileSync(path.join(root, 'workers/wrangler.toml'), 'utf8');
runStorage(guardianConfig);
assert.equal(copies.length, 1);
assert(copies[0][0].endsWith(path.join('workers', 'migrations', '033_shared_web_contributions_v1.sql')));
const derivedConfig = JSON.parse([...writes.values()][0]);
assert.equal(derivedConfig.d1_databases[0].database_name, 'guardian-db');
assert(path.isAbsolute(derivedConfig.d1_databases[0].migrations_dir));
assert(copies[0][1].startsWith(derivedConfig.d1_databases[0].migrations_dir + path.sep));
assert.throws(() => runStorage(guardianConfig.replace('guardian-db', 'different-db')), /identity mismatch/);
assert.throws(() => runStorage(guardianConfig + '\n[[d1_databases]]\nbinding="OTHER"\n'), /one Guardian database/);
const proofPreflight = workflow.match(/node -e '(const names=JSON\.parse[^\n]+)' "\$RUNNER_TEMP\/d114-secret-names\.json"/)[1];
const checkProofNames = names => vm.runInNewContext(proofPreflight, {
  require: () => ({readFileSync: () => JSON.stringify(names)}), process: {argv: ['node','names.json']},
});
checkProofNames([{name:'SHARED_WEB_SOURCE_BINDING_PRIVATE_JWK'}]);
assert.throws(() => checkProofNames([]), /Dedicated source proof key/);
assert.throws(() => checkProofNames([{name:'APP_RUNTIME_SSO_PRIVATE_JWK'},{name:'APP_RUNTIME_TOKEN_PRIVATE_JWK'}]), /Dedicated source proof key/);

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'app-runtime-release-config-'));
try {
  const json = (file, value) => fs.writeFileSync(path.join(fixture, file), JSON.stringify(value));
  fs.mkdirSync(path.join(fixture, 'app-runtime-management/contracts'), { recursive: true });
  json('app-runtime-management/contracts/package.json', { version: '1.1.0' });
  const worker = [
    { created_on: '2026-09-14T00:00:00Z', versions: [{ percentage: 100, version_id: 'old-worker' }] },
    { created_on: '2026-09-15T00:00:00Z', versions: [{ percentage: 100, version_id: 'new-worker' }] },
  ];
  json('runtime-worker-deployments.json', worker);
  json('guardian-worker-deployments.json', [worker[0]]);
  // A missing Source must not match the new SHA before its real deployment.
  json('runtime-pages-deployments.json', [{ Id: 'unknown-source' }, { Id: 'new-page', Source: 'abcdef0', Deployment: 'https://example.invalid' }]);
  json('main-pages-deployments.json', [{ Id: 'unchanged-main', Source: '1234567' }]);
  json('runtime-r2-latest.json', { version: '2.0.6' });
  const run = (applied, guardianApplied = '', shadowPrepared = false, overrides = {}) => {
    const result = spawnSync(process.execPath, [path.join(root, 'tools/write-app-runtime-release-manifest.js')], {
      cwd: fixture, encoding: 'utf8', env: {
        ...process.env, GITHUB_SHA: 'abcdef0123456789', GITHUB_STEP_SUMMARY: '',
        RELEASE_JOB_STATUS: 'failure',
        RELEASE_STEPS: JSON.stringify({ main_pages_smoke: { outcome: 'failure' }, runtime_deploy: { outcome: 'success' }, runtime_pages_deploy: { outcome: 'success' } }),
        APPLIED_RUNTIME_MIGRATIONS: applied, EXPECTED_RUNTIME_MIGRATIONS: 'must-not-be-recorded.sql',
        APPLIED_GUARDIAN_MIGRATIONS: guardianApplied, PREPARE_SHARED_ACCESS_SHADOW: String(shadowPrepared),
        DEPLOY_RUNTIME_WORKER: 'true', DEPLOY_RUNTIME_PAGES: 'true',
        DEPLOY_GUARDIAN_WORKER: 'false', DEPLOY_MAIN_PAGES: 'false',
        ...overrides,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(fs.readFileSync(path.join(fixture, 'app-runtime-production-manifest.json'), 'utf8'));
  };
  const manifest = run('0008_runtime_application_knowledge.sql');
  assert.equal(manifest.contractVersion, '1.1.0');
  assert.equal(manifest.jobStatus, 'failure');
  assert.equal(manifest.stepOutcomes.main_pages_smoke, 'failure');
  assert.deepEqual(manifest.deployedResources, ['runtimeWorker', 'runtimePages']);
  assert.deepEqual(manifest.runtimeMigrations, ['0008_runtime_application_knowledge.sql']);
  assert.equal(manifest.runtimeWorkerVersion, 'new-worker');
  assert.equal(manifest.guardianWorkerVersion, 'old-worker');
  assert.equal(manifest.runtimePages.id, 'new-page');
  assert.equal(manifest.mainPages.id, 'unchanged-main');
  assert.equal(manifest.r2Latest.version, '2.0.6');
  assert.deepEqual(run('').runtimeMigrations, []);
  assert.deepEqual(manifest.guardianMigrations, []);
  assert.equal(manifest.sharedAccessShadowPrepared, false);
  const shadowManifest = run('', '033_shared_web_contributions_v1.sql', true);
  assert.deepEqual(shadowManifest.guardianMigrations, ['033_shared_web_contributions_v1.sql']);
  assert.equal(shadowManifest.sharedAccessShadowPrepared, true);
  json('runtime-worker-deployments.json', []);
  json('runtime-pages-deployments.json', []);
  json('runtime-r2-latest.json', null);
  const incomplete = run('');
  assert.equal(incomplete.jobStatus, 'failure');
  assert.equal(incomplete.runtimeWorkerVersion, null);
  assert.equal(incomplete.runtimePages, null);
  assert.equal(incomplete.r2Latest, null);
  const failedDeploy = run('', '', false, { RELEASE_STEPS: JSON.stringify({
    runtime_deploy: { outcome: 'failure' }, runtime_pages_deploy: { outcome: 'skipped' },
  }) });
  assert.deepEqual(failedDeploy.deployedResources, []);
  assert.deepEqual(failedDeploy.requestedResources, ['runtimeWorker', 'runtimePages']);
  fs.writeFileSync(path.join(fixture, 'runtime-worker-deployments.json'), 'invalid');
  assert(run('').evidenceErrors.includes('Unavailable evidence: runtime-worker-deployments.json'));
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}
console.log('app-runtime-release-config tests: PASS');
