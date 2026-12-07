import { defineConfig } from './vendor/zbc/src/index'

export default defineConfig({
  project: 'cedarpad',
  // The default workspace's compute (an sbx sandbox) is not a zbc environment: it is built and
  // replaced by `bun run deploy:sandbox` (ADR-0028). The `workspace` environment that converged a
  // self-hosted VM was removed with the VM.
  environments: ['production', 'preview'],
  // Secrets open through the Key Broker (a browser sign-in, no age key; an age
  // key named in SOPS_AGE_KEY_FILE is used instead). The broker also holds the
  // Cloudflare root token: admin-access-token mints through it, so
  // CLOUDFLARE_ROOT_TOKEN is read from no file.
  keyBroker: { url: 'https://keys.zabaca.com', rootToken: 'CLOUDFLARE_ROOT_TOKEN' },
})
