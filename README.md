# nWokspace

nWokspace is a local-first workspace for contacts, encrypted messaging, collaborative documents, Drive files, and quick capture. It is a React and TypeScript progressive web app with IndexedDB and OPFS storage, Web Crypto, and optional peer-to-peer and user-hosted relay paths.

## Development setup

Use Node.js 26 LTS and npm 11. The project pins its Node major in `.nvmrc` and records its npm dependency graph in `package-lock.json`.

```powershell
npm ci
npm run dev
```

Create `.env.local` from `.env.example` only when a feature needs a Gemini API key. Do not commit `.env.local` or place private application keys in client-side environment variables.

## Project checks

```powershell
npm run typecheck
npm run build
```

GitHub Actions uses the same Node major and `npm ci` before typechecking and building for GitHub Pages.

To enable publishing, a repository admin must open **Settings → Pages → Build and deployment** and set **Source** to **GitHub Actions**. The deployment uses the `github-pages` environment. The workflow reads the Pages base path during the build, so it supports both repository subpaths (for example, `/nwokspace/`) and custom domains.

## Architecture and roadmap

The full project review, current security gaps, target architecture, roadmap, and acceptance criteria are in [PROJECT_FLAGSHIP_BLUEPRINT.md](PROJECT_FLAGSHIP_BLUEPRINT.md).

## Security and data recovery

Security properties differ by feature. New Drive writes require an unlocked vault and wrap each file key with the vault DEK; older raw file keys are migrated when a vault is unlocked and the file is opened. Inbox envelopes and live Docs frames are encrypted for transport, but local Inbox rows and Docs update history remain readable to the app in the browser profile. Docs invites are bearer links: anyone with the current link can edit, and the collaborator list is not authenticated membership. Inbox file references are local only and cannot be sent as attachments yet.

Encrypted workspace snapshots include Drive ciphertext and Docs update history, but exclude account identity keys and mounted-folder permissions. Restoring to a new profile requires creating a new identity first; peers will see a key change even if you reuse the same handle. Keep the original backup until restored content has been checked. Drive writes, P2P transfer, and mounted-folder sync currently support files up to 64 MiB.

See [PROJECT_FLAGSHIP_BLUEPRINT.md](PROJECT_FLAGSHIP_BLUEPRINT.md) for the current roadmap and remaining release gates.
