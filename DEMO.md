# Demo: suivre la dernière release et déployer automatiquement

Objectif : une démo publique qui suit **le dernier tag `v*`**, se déploie
toute seule et garde un rollback immédiat. Pas de build à la main, pas de
copie en place : chaque release est un dossier immuable et `current` est un
symlink commuté atomiquement.

## Flux

```
git tag -a v1.2.3 && git push origin v1.2.3
        │
        ▼
Forgejo Actions (runner self-hosted sur la machine de démo)
  1. node --test tests/
  2. VERSION=v1.2.3 node tools/build-dist.mjs
  3. ./tools/deploy-demo.sh dist v1.2.3
        │
        ▼
/srv/avera/releases/v1.2.3/        (artefact statique complet)
/srv/avera/current -> releases/v1.2.3
        │
        ▼
Caddy (ou nginx) sert /srv/avera/current avec COOP/COEP
https://demo.example.com/          → toujours la dernière release
https://demo.example.com/version.json → { version, commit, builtAt }
```

Le runner est sur la machine de démo : le déploiement est un `rsync` local +
un changement de symlink. Pas de clé SSH, pas de secret de déploiement.

## Arborescence hôte

```
/srv/avera/
  releases/
    v1.2.2/            # releases immuables
    v1.2.3/
  current -> releases/v1.2.3
```

L'utilisateur du runner (ex. `avera`) doit posséder `/srv/avera`. Caddy lit
`current` ; aucun restart nécessaire.

## Ce que contient l'artefact

`node tools/build-dist.mjs` produit `dist/` :

```
dist/
  app/                  UI, workers, fonts, flags, samples.json public
  packages/             démux JS + vendors WASM (libass, bitmap, FFmpeg…)
  server.mjs            serveur statique/Range/COOP-COEP de secours
  version.json          { version, commit, builtAt }
  NOTICE.md README.md BROWSERS.md
```

Exclus volontairement : `tests/`, `media/` (gros/privé), `crates/`, `target/`,
`.git`, `server/certs/` (TLS géré par le proxy) et
`app/samples/samples.local.json` (le repo pointe vers des médias gitignorés).

- **WASM du démux** : si `wasm-pack` est présent, le build reconstruit
  `packages/demux-wasm/web` ; sinon un build existant est réutilisé, sinon le
  fallback JS est utilisé (message d'avertissement).
- **Échantillons de démo** : optionnellement, un `samples.demo.json` à la
  racine (gitignoré) est copié en `app/samples/samples.local.json`. Il suit le
  même format que `samples.json` (tableau `{name, credit, path, selected?}`)
  et ne doit contenir que des URLs publiques.
- **Version** : `VERSION=v1.2.3 node tools/build-dist.mjs` (sinon
  `git describe --tags --always --dirty`).

## Runner / CI

Le workflow fourni est `.forgejo/workflows/release.yml` :

- déclenché sur `push` d'un tag `v*` (et manuellement avec un tag) ;
- `runs-on: self-hosted` : le runner doit être sur la machine de démo ;
- exécute les tests unitaires, le build, puis `tools/deploy-demo.sh`.

Prérequis du runner : Node ≥ 22, git, rsync, droits d'écriture sur
`/srv/avera`. `wasm-pack` + toolchain Rust sont optionnels (sinon fallback JS).
Les actions `actions/checkout@v4` doivent être disponibles sur l'instance
Forgejo (proxy d'actions ou mirror). Sinon, même résultat à la main :

```sh
node --test tests/
VERSION=v1.2.3 node tools/build-dist.mjs
AVERA_DEMO_ROOT=/srv/avera ./tools/deploy-demo.sh dist v1.2.3
```

ou dans un hook `post-receive` du dépôt.

Le gate E2E complet n'est pas dans le workflow par défaut : il demande les
médias gitignorés et Playwright. Les scénarios **fixtures** (`sync`, `subs`,
`advanced`) peuvent être activés en décommentant l'étape (le runner a besoin
de `playwright-core` et d'un Chromium). Les scénarios lourds restent sur la
machine de dev.

## Serveur web : Caddy (recommandé)

```caddyfile
demo.example.com {
    root * /srv/avera/current
    encode zstd gzip

    header {
        Cross-Origin-Opener-Policy   same-origin
        Cross-Origin-Embedder-Policy require-corp
        Cross-Origin-Resource-Policy cross-origin
        Permissions-Policy "camera=(), microphone=(), geolocation=(), fullscreen=(self), picture-in-picture=(self)"
        -Server
    }

    # La release change derrière la même URL : revalidation systématique.
    # Les gros WASM répondent 304 tant qu'ils n'ont pas changé.
    header Cache-Control "no-cache"

    @wasm path *.wasm
    header @wasm Content-Type application/wasm

    file_server
}
```

Pourquoi ces en-têtes :

- **COOP `same-origin` + COEP `require-corp`** : obligatoires pour
  `SharedArrayBuffer` (ring audio) ;
- **CORP `cross-origin`** sur les assets de la démo ; les échantillons
  distants (`samples.json`, ex. `https://kytech.fr/...`) doivent envoyer
  CORS/CORP — c'est déjà le cas du serveur d'échantillons actuel ;
- **Permissions-Policy** explicite : évite les warnings
  `Unrecognized feature: private-state-token-*` ajoutés par un proxy par
  défaut ;
- **`application/wasm`** : indispensable pour `WebAssembly.instantiateStreaming`.

Si un jour la démo est très visitée, servir chaque release sous
`/r/<version>/` et passer les assets immuables en `public, max-age=31536000,
immutable` ; `current` peut rediriger vers la version. Pour une démo, le
`no-cache` + ETag est plus simple et évite tout mélange de versions.

## Fallback : `server.mjs` + systemd

```ini
# /etc/systemd/system/avera-demo.service
[Unit]
Description=AVera demo (static)
After=network.target

[Service]
WorkingDirectory=/srv/avera/current
ExecStart=/usr/bin/node /srv/avera/current/server.mjs --port 8455 \
  --tls --cert /etc/avera/demo.crt --key /etc/avera/demo.key
Restart=always
User=avera

[Install]
WantedBy=multi-user.target
```

`server.mjs` résout sa racine au démarrage : après un deploy, redémarrer le
service. `tools/deploy-demo.sh` accepte un hook :

```sh
AVERA_DEMO_ROOT=/srv/avera \
AVERA_DEMO_RELOAD="systemctl restart avera-demo" \
./tools/deploy-demo.sh dist v1.2.3
```

Caddy reste préférable (TLS auto, HTTP/2, zéro restart).

## Version visible

`version.json` est généré à la racine de l'artefact. L'app le lit
(`../version.json`) et affiche `v1.2.3 · abc1234` dans la barre du haut ; la
valeur est aussi dans Stats for nerds (`Demo`). En dev, l'absence du fichier
masque simplement le badge.

## Rollback

```sh
cd /srv/avera
ln -sfn "$PWD/releases/v1.2.2" current.next
mv -Tf current.next current
```

Le deploy conserve les **5 dernières** releases (`AVERA_DEMO_KEEP` pour
changer). Caddy prend le changement immédiatement ; `server.mjs` doit être
redémarré.

## Aperçu de `main` (optionnel)

Pour tester avant un tag, un deuxième workflow peut déployer `main` dans
`/srv/avera-preview/current` (même `build-dist` + `deploy-demo` avec
`AVERA_DEMO_ROOT=/srv/avera-preview`), exposé sur
`https://preview.example.com`. La démo publique ne suit que les tags.

## Données privées

La démo ne doit contenir **que** des échantillons publics (`samples.json`,
`kytech.fr/sample-video-files/...`). Ne jamais copier `media/` ni de
`samples.local.json` avec des URLs privées dans `dist`. Les fixtures de test
(`tests/fixtures`) ne sont pas dans l'artefact.

## Checklist de mise en route

1. DNS + TLS pour `demo.example.com` (Caddy).
2. Utilisateur `avera`, `/srv/avera/{releases,current}`.
3. Runner Forgejo self-hosted sur la machine (Node/git/rsync), label
   `self-hosted` ; ou deploy manuel/hook.
4. Caddy avec les en-têtes ci-dessus ; vérifier
   `https://demo.example.com/version.json`.
5. `git tag -a v0.1.0 -m "demo" && git push origin v0.1.0`.
6. Vérifier `current` + le badge de version dans l'UI + un rollback.
