import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The workspace's sandbox on Agent Substrate (Home's option 01 of sandbox-wakes-make-a-new-pod-and-sleepers-live-on-one-machine, step D): the image carries sbx-init, whose source is Home's and never copied here,
// and the move's declaration is read by Home's move. What these pin is what a slip would make silent: a second copy of sbx-init that drifts, a start command written in two places, a real secret carried
// without being named as one, and a change to the container form (which Cloudflare builds and which must not change).

const CANVAS = join(import.meta.dir, '..');
const read = (f: string) => readFileSync(join(CANVAS, f), 'utf8');
const lines = (text: string) => Object.fromEntries(text.split('\n').filter((l) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/^"(.*)"$/, '$1')]));

describe('sbx-init in the sandbox form of the image', () => {
  const dockerfile = read('Dockerfile');
  const pin = lines(read('sandbox/sbx-init.pin'));

  test('is built from a folder the deploy puts in the context at a pinned commit of Home, and is not in this repository', () => {
    expect(pin['commit']).toMatch(/^[0-9a-f]{40}$/);
    expect(pin['tree']).toMatch(/^[0-9a-f]{40}$/);
    expect(dockerfile).toMatch(/FROM docker\.io\/library\/golang:[\d.]+ AS sbxinit\nWORKDIR \/src\nCOPY sbx-init-src\/ \.\/\nRUN CGO_ENABLED=0 GOOS=linux go vet \.\/\.\.\. && CGO_ENABLED=0 GOOS=linux go build /);
    expect(dockerfile).toContain('COPY --from=sbxinit /sbx-init /usr/local/bin/sbx-init');
    expect(() => readFileSync(join(CANVAS, 'sbx-init-src/main.go'))).toThrow();
    expect(() => readFileSync(join(CANVAS, 'sbx-init/main.go'))).toThrow();
  });

  test("the stage is only the sandbox form's: it is not a base of the shared step, and each form's entrypoint is what it was (the container's is the stack, the sandbox's is sandboxd)", () => {
    const base = dockerfile.slice(dockerfile.indexOf('AS base'), dockerfile.indexOf('AS image-container'));
    expect(base).not.toContain('sbx-init');
    expect(dockerfile).toContain('ENTRYPOINT ["bun", "scripts/container-start.ts"]');
    expect(dockerfile).toContain('ENTRYPOINT ["/usr/local/bin/sandboxd", "--root-dir=/workspace", "--grpc-port=49982", "--rest-port=49983"]');
    const sandbox = dockerfile.slice(dockerfile.indexOf('AS image-sandbox'));
    expect(sandbox).toContain('COPY --from=sbxinit');
  });

  test("the deploy puts the pinned folder in the context, refuses one that is not the pinned tree, and has a --build-only that reads no secret and makes no sandbox", () => {
    const deploy = read('scripts/deploy-sandbox.sh');
    expect(deploy).toContain('sandbox/sbx-init.pin');
    expect(deploy).toContain('rev-parse "$PIN_COMMIT:packages/sandboxes/image/sbx-init"');
    expect(deploy).toContain('"$PIN_TREE"');
    expect(deploy).toContain('--strip-components=4');
    // the init stage is held equal to Home's generic image's (the Go version and the build commands) before anything is built
    expect(deploy).toContain('init_stage()');
    expect(deploy).toContain('[ -n "$HOME_STAGE" ] && [ "$HOME_STAGE" = "$OWN_STAGE" ]');
    expect(deploy.indexOf('OWN_STAGE=')).toBeLessThan(deploy.indexOf('"$SBX" image build'));
    expect(deploy.indexOf('--build-only) BUILD_ONLY=1')).toBeGreaterThan(0);
    // the supervisor's bearer is read only when a sandbox is made, never by --build-only; the image is printed and the script ends before anything is created
    expect(deploy).toMatch(/if \[ "\$EXISTS" = 0 \] && \[ "\$BUILD_ONLY" = 0 \]; then/);
    expect(deploy.indexOf('if [ "$BUILD_ONLY" = 1 ]; then echo "$IMAGE"; exit 0; fi')).toBeLessThan(deploy.indexOf('"$SBX" replace "$NAME"'));
    expect(deploy.indexOf('if [ "$BUILD_ONLY" = 1 ]; then echo "$IMAGE"; exit 0; fi')).toBeLessThan(deploy.indexOf('"$SBX" create "$NAME"'));
  });
});

describe("the workspace's declaration for its move", () => {
  const base = lines(read('sandbox/workspace.env'));
  const own = lines(read('sandbox/workspace.substrate.env'));

  test("the start command is one place's: the sbx declaration's, which the deploy and the move both use, and it starts in the canvas package the stack's own settings name", () => {
    expect(read('scripts/deploy-sandbox.sh')).toContain('--cmd "$START_CMD"');
    expect(base['START_CMD']).toBe(`cd ${base['CANVAS_CWD']} && exec bun run scripts/ws-supervisor.ts`);
    expect(own['ENV_WS_CANVAS_CWD']).toBe(base['CANVAS_CWD']);
    expect(own['ENV_WS_SUPERVISOR_PORT']).toBe(base['SUPERVISOR_PORT']);
    expect(own['ENV_WS_VITE_PORT']).toBe(base['STACK_PORT']);
  });

  test('is a workspace bound to the model route alone, which carries nothing, and which names its one real secret as real (the supervisor\'s bearer), so the move cannot carry it unannounced', () => {
    expect(own['MOVE_KIND']).toBe('workspace');
    expect(own['ROUTES']).toBe('anthropic');
    expect(own['BASE']).toBe('workspace.env');
    expect(own['SECRETENV_WS_SUPERVISOR_TOKEN']).toBe('prod:WS_SUPERVISOR_TOKEN');
    expect(own['REAL_SECRET_ENV']).toBe('WS_SUPERVISOR_TOKEN');
    expect(own['SECRETFILE_prod']).toBe('packages/infra/environments/production/secrets.yaml');
    // nothing else secret-shaped is in it
    expect(Object.keys(own).filter((k) => k.startsWith('SECRETENV_'))).toEqual(['SECRETENV_WS_SUPERVISOR_TOKEN']);
    for (const [k, v] of Object.entries(own)) if (k.startsWith('ENV_')) expect(v, k).not.toMatch(/^(sk-ant-|ik_|xk_)/);
  });
});
