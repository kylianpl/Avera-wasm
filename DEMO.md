# Demo : suivre la dernière release et déployer automatiquement

Objectif : une démo publique qui suit **le dernier tag `v*`**, se met à jour
toute seule et garde un rollback immédiat — **sans runner CI sur la machine
de démo**.

## Sécurité : pourquoi pas le runner sur la démo

Un runner Forgejo self-hosted exécute le code du workflow du dépôt (et des
actions/dépendances qu'il utilise) avec les droits de l'utilisateur du
runner. En **mode host sur la machine de démo**, un tag, un commit, une PR ou
une dépendance compromise donne donc de l'exécution de code sur l'hôte :
défacement, minage, scan réseau, lecture de fichiers lisibles, usage du token
du runner. Même avec des tags protégés, c'est une surface d'attaque inutile.

Un runner **Docker** (`docker://node:current-trixie`, label `ubuntu-latest`)
est déjà mieux : le job tourne dans un conteneur, pas directement sur l'hôte.
Il voit son workspace et le réseau, mais pas `/srv/avera` si tu ne le montes
pas. C'est le mode recommandé pour le workflow de **publication** ; la machine
de démo, elle, ne fait que tirer l'artefact.

Le modèle propre :

- le runner CI (séparé, idéalement éphémère/en conteneur) **ne touche jamais**
  la machine de démo : il teste, build et publie un **asset de release**
  (`dist-v1.2.3.tar.gz` + SHA256) ;
- la machine de démo **tire** la dernière release via un timer systemd,
  vérifie le SHA256, extrait dans `releases/<tag>` et bascule `current`
  atomiquement. Aucun accès entrant, aucun runner sur la démo.

La confiance repose sur le dépôt/tag/release : protège les comptes
mainteneurs et les tags. Le SHA256 vérifie l'intégrité, pas l'auteur ; pour
aller plus loin, signe l'artefact (minisign/cosign) et vérifie la signature
dans `demo-pull-deploy.sh`.

Si tu veux malgré tout un runner sur la démo : runner **éphémère/rootless en
conteneur**, utilisateur dédié sans sudo, aucun montage hôte sauf le dossier
`releases`, aucun secret, `permissions: contents: read`, limites systemd
(CPU/Memory/Tasks), réseau filtré. Et accepte qu'une compromission puisse
défigurer la démo.

## Flux (pull)

```
git tag -a v1.2.3 && git push origin v1.2.3
        │
        ▼
Forgejo Actions — runner séparé/éphémère (.forgejo/workflows/release.yml)
  1. node --test tests/
  2. VERSION=v1.2.3 node tools/build-dist.mjs
  3. tar + sha256 → release asset (Forgejo)
        │
        ▼
Machine de démo — timer systemd (toutes les 5 min)
  tools/demo-pull-deploy.sh
    GET /releases/latest
    download dist-v1.2.3.tar.gz + .sha256
    sha256sum -c
    extract → /srv/avera/releases/v1.2.3
    current -> v1.2.3 (swap atomique)
        │
        ▼
Caddy sert /srv/avera/current
https://demo.example.com/            → dernière release
https://demo.example.com/version.json → { version, commit, builtAt }
```

## Arborescence hôte

```
/srv/avera/
  releases/
    v1.2.2/
    v1.2.3/
  current -> releases/v1.2.3
```

L'utilisateur du timer (`avera`) possède `/srv/avera`. Caddy lit `current` ;
aucun restart nécessaire.

## Artefact

`node tools/build-dist.mjs` produit `dist/` :

```
dist/
  app/                  UI, workers, fonts, flags, samples.json public
  packages/             démux JS + vendors WASM (libass, bitmap, FFmpeg…)
  server.mjs            serveur statique/Range/COOP-COEP de secours
  version.json          { version, commit, builtAt }
  NOTICE.md README.md BROWSERS.md
```

Exclus : `tests/`, `media/` (gros/privé), `crates/`, `target/`, `.git`,
`server/certs/` et `app/samples/samples.local.json` (le repo pointe vers des
médias gitignorés).

- **WASM du démux** : si `wasm-pack` est présent, rebuild de
  `packages/demux-wasm/web` ; sinon un build existant est réutilisé, sinon le
  fallback JS (avertissement).
- **Échantillons de démo** : un `samples.demo.json` à la racine (gitignoré)
  est copié en `app/samples/samples.local.json` ; uniquement des URLs
  publiques.
- **Version** : `VERSION=v1.2.3` (sinon `git describe --tags --always --dirty`).

## CI : publier la release

`.forgejo/workflows/release.yml` :

- déclenché sur `push` d'un tag `v*` (et manuellement avec un tag) ;
- `runs-on: ubuntu-latest` : adapte le label à ton instance. Un runner
  **Docker** (`docker://node:current-trixie`) exécute le job dans un
  conteneur : c'est déjà mieux que le mode host. Le conteneur doit avoir
  Node/git/`tar`/`sha256sum`/`curl` (c'est le cas de `node:current-trixie`).
  `wasm-pack`/Rust sont optionnels : sans eux, `build-dist.mjs` utilise le
  fallback JS du démux (avertissement) ; une étape commentée permet de les
  installer. Le job ne monte pas `/srv/avera` et ne déploie pas : il publie
  seulement vers Forgejo.
- `permissions: contents: write` + `RELEASE_TOKEN` = token de job
  (ou secret `FORGEJO_RELEASE_TOKEN` si l'instance ne l'accorde pas) ;
- tests unitaires, build, `tar` + `sha256`, création de la release Forgejo et
  upload des deux assets. Aucune étape de déploiement.

Prérequis du runner : Node ≥ 22, git, `tar`, `sha256sum`, `curl`.
`wasm-pack` + Rust sont optionnels (sinon fallback JS). Le gate E2E complet n'est pas inclus par
défaut (médias gitignorés + Playwright) ; les scénarios **fixtures** (`sync`,
`subs`, `advanced`) peuvent être ajoutés sur un runner qui a Chromium.

Si Forgejo Actions n'est pas disponible : build et publication à la main ou
via un hook, puis la même release asset. La démo ne change pas de modèle.

Pour un déploiement **manuel/local** (pas la démo publique),
`tools/deploy-demo.sh dist <tag>` fait le même switch atomique sans passer par
la release : pratique en dev, à éviter depuis un runner host sur la démo.

## Déploiement pull sur la machine de démo

Prérequis de la machine de démo : `curl`, `tar`, `sha256sum`, `python3`
(parsing JSON). Installe le script et un timer systemd :

```sh
install -m 755 tools/demo-pull-deploy.sh /usr/local/bin/avera-demo-pull

cat >/etc/avera/demo.env <<'EOF'
AVERA_DEMO_ROOT=/srv/avera
FORGEJO_URL=https://git.kytech.fr
FORGEJO_REPO=Kylian/avera-wasm
FORGEJO_TOKEN_FILE=/etc/avera/forgejo.token
# AVERA_DEMO_RELOAD=systemctl restart avera-demo   # fallback server.mjs
EOF
chmod 640 /etc/avera/demo.env
# Dépôt privé : token en lecture seule
install -m 640 /dev/null /etc/avera/forgejo.token   # puis écrire le token
```

```ini
# /etc/systemd/system/avera-demo-pull.service
[Unit]
Description=AVera demo pull deploy
After=network-online.target

[Service]
Type=oneshot
User=avera
EnvironmentFile=/etc/avera/demo.env
ExecStart=/usr/local/bin/avera-demo-pull
```

```ini
# /etc/systemd/system/avera-demo-pull.timer
[Unit]
Description=Pull the latest AVera demo release

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
Persistent=true

[Install]
WantedBy=timers.target
```

```sh
systemctl daemon-reload
systemctl enable --now avera-demo-pull.timer
sudo -u avera /usr/local/bin/avera-demo-pull   # premier run manuel
```

Le script :

- prend `releases/latest` (fallback liste) et ignore les tags non `v*` ;
- compare `current/version.json` au tag (idempotent) ;
- télécharge le tarball + le `.sha256`, vérifie, extrait ;
- vérifie que `version.json` correspond au tag ;
- bascule `current` atomiquement et garde les 5 dernières releases ;
- `AVERA_DEMO_RELOAD` pour redémarrer le fallback `server.mjs`.

Le dépôt étant privé ou public, le token est optionnel ; pour un dépôt privé,
il doit être **lecture seule** (pas d'écriture dépôt/release).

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

- **COOP `same-origin` + COEP `require-corp`** : obligatoires pour
  `SharedArrayBuffer` (ring audio) ;
- **CORP `cross-origin`** sur les assets ; les échantillons distants
  (`samples.json`, ex. `https://kytech.fr/...`) doivent envoyer CORS/CORP ;
- **Permissions-Policy** explicite : évite les warnings
  `Unrecognized feature: private-state-token-*` ajoutés par un proxy ;
- **`application/wasm`** : requis pour `WebAssembly.instantiateStreaming`.

Pour un fort trafic, servir chaque release sous `/r/<version>/` et passer les
assets immuables en `public, max-age=31536000, immutable` ; pour une démo,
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

`server.mjs` résout sa racine au démarrage : après un pull, redémarrer le
service (`AVERA_DEMO_RELOAD="systemctl restart avera-demo"` dans
`/etc/avera/demo.env`). Caddy reste préférable (TLS auto, HTTP/2, zéro
restart).

## Version visible

`version.json` est généré à la racine de l'artefact. L'app le lit
(`../version.json`) et affiche `v1.2.3 · abc1234` dans la barre du haut ; la
valeur est aussi dans Stats for nerds (`Demo`). En dev, le `version.json`
placeholder affiche « dev ».

## Rollback

```sh
cd /srv/avera
ln -sfn "$PWD/releases/v1.2.2" current.next
mv -Tf current.next current
```

Le timer garde les **5 dernières** releases (`AVERA_DEMO_KEEP`). Caddy prend
le changement immédiatement ; `server.mjs` doit être redémarré.

## Aperçu de `main` (optionnel)

Publier un asset `preview` (prerelease) depuis un workflow `main`, et faire
tourner un second `demo-pull` avec un `FORGEJO_RELEASE=preview` (ou un petit
script qui cible ce tag) sur `https://preview.example.com`. La démo publique
ne suit que les tags `v*`.

## Données privées

La démo ne contient **que** des échantillons publics (`samples.json`,
`kytech.fr/sample-video-files/...`). Ne jamais copier `media/` ni un
`samples.local.json` avec des URLs privées dans `dist`. Les fixtures de test
ne sont pas dans l'artefact.

## Checklist

1. DNS + TLS pour `demo.example.com` (Caddy).
2. Utilisateur `avera`, `/srv/avera/{releases,current}`.
3. Runner CI **séparé** (pas la démo) avec Node/git/tar ; ou publication
   manuelle de la release.
4. `demo-pull-deploy.sh` + timer + `/etc/avera/demo.env` sur la démo.
5. Caddy avec les en-têtes ci-dessus ; vérifier `/version.json`.
6. `git tag -a v0.1.0 -m "demo" && git push origin v0.1.0`.
7. Attendre le timer (ou `sudo -u avera /usr/local/bin/avera-demo-pull`),
   vérifier le badge de version et un rollback.
