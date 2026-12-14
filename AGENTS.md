# AGENTS.md

Crawler d'offres d'emploi (APIs des ATS), scoring LLM contre le profil de Mike, viewer web local et notifications Discord.

Ce fichier ne contient que ce que le code ne dit pas. Pour les endpoints, les symboles et l'UI, lire le code. Si ce fichier contredit le code, le code a raison : le signaler à Mike.

## Suivi

État, décisions et prochaines actions : `/mnt/c/Users/levym/Documents/Obsidian Vault/job-crawler-v2/Suivi V2.md`. Tous les agents la lisent en début de session, seul l'intégrateur la met à jour. Elle est privée : ne pas en recopier le contenu dans le dépôt, qui est public.

## Rôles

- **Intégrateur** : un seul à la fois, désigné par Mike. Il est le seul à écrire dans le worktree `v2` (`job-crawler-v2`), qui sert à la validation et à l'intégration.
- **Agent de tâche** : écrit uniquement dans le worktree et la branche qui lui sont attribués.
- **Relecteur** : lecture seule, sans worktree dédié.
- **Sans rôle attribué, rester en lecture seule.** Une demande explicite de Mike d'écrire dans `v2` vaut autorisation pour cette demande seulement.
- Aucun push ni merge vers `main` sans décision explicite de Mike.

## Déroulement d'une tâche

Par défaut, un agent implémente et un autre relit le diff. Ne paralléliser que des tâches sans fichier commun ni dépendance.

1. Déclarer l'objectif, le périmètre et les fichiers partagés touchés.
2. Créer une branche `v2-task/<agent>-<sujet>` et un worktree `../job-crawler-v2-<agent>-<sujet>` depuis le commit `v2` convenu.
3. Implémenter, puis lancer les vérifications des composants touchés.
4. Remettre : commit, résumé, commandes lancées avec leur résultat, points ouverts. Dire ce qui n'a pas été testé.
5. L'intégrateur relit, intègre les branches une à une, teste le résultat combiné et met à jour la note de suivi (branches, responsables, état, décisions).

Fichiers à modifier par une seule tâche à la fois : schéma SQLite (`crawler/src/catalog-store.ts`, `viewer/src/lib/db.ts`, `viewer/src/lib/analysis.ts`), `docker-compose.yml`, contrats JSON entre matcher et viewer, `AGENTS.md`.

Au modèle local : des tâches bornées (cas de test, documentation, relecture). S'il écrit du code, mêmes règles.

## Préparer un worktree

Git ignore des fichiers nécessaires à l'exécution. Ils sont dans le checkout principal, `../job-scrapper`. Les copier, pas de lien symbolique : il serait cassé dans les conteneurs.

| Besoin | Action |
|---|---|
| Scoring ou éval | Copier `matcher/career-ops/`. **Sans lui, rien ne plante** : le LLM reçoit `File cv.md not found` comme CV et les scores ne valent rien |
| Appels LLM | Créer un `.env` avec `NVIDIA_API_KEY` |
| Crawl | Copier un `sources/<provider>.sample.json` en `sources/<provider>.json` et remplacer l'identifiant fictif par une vraie entreprise |
| Viewer | Il exige un `crawler/state/catalog.sqlite` existant : lancer d'abord un petit crawl |
| User story | Lire `../job-scrapper/BACKLOG.md` et `user-stories/` sur place. `_context.md` est en partie périmé |

Dans tout `.env` de test, ne jamais recopier celui de production tel quel :

```
DISCORD_WEBHOOK_URL=
SAVED_SEARCH_ANALYZER_ENABLED=0
```

Sinon le viewer poste sur le vrai Discord et lance seul des analyses LLM (toutes les 60 s par défaut).

Les volumes sont relatifs, donc séparés par worktree. Depuis la bascule du 2026-12-14, les données réelles sont dans `job-crawler-v2/crawler/state`, et le viewer de Mike tourne depuis `v2` sur le port 3000 : ne jamais les monter ni les modifier depuis un worktree de tâche. `../job-scrapper/crawler/state` garde la V1 intacte pour un retour en arrière : ne pas y toucher non plus.

Pour nettoyer, lancer `docker compose down --rmi local` depuis le worktree de test. Les fichiers créés dans `crawler/state` et `crawler/output` appartiennent à root : les supprimer via un conteneur avant `git worktree remove`.

## Commandes

Toujours passer par Docker, jamais `npm`, `npx` ou `python` directement sur l'hôte. Reconstruire sans demander.

```sh
# Crawler : tests
docker run --rm "$(docker build -q --target build ./crawler)" npm test

# Crawler : petit crawl, crée le catalogue
docker compose run --rm crawler --providers greenhouse --sample 1

# Crawler : tests de la recherche d'entreprises (utilisation : README, « Find new companies »)
docker run --rm -v "$PWD:/repo" -w /repo/crawler python:3.12-slim python -m unittest test_discover_companies

# Matcher : éval déterministe, sans appel LLM (nécessite career-ops/)
docker compose run --rm eval

# Matcher : tests du choix et du remplacement des modèles, sans réseau
docker compose run --rm --entrypoint python matcher -m unittest test_model_pool

# Matcher : état réel des modèles (nécessite NVIDIA_API_KEY)
docker compose run --rm --entrypoint python matcher model_pool.py

# Viewer : vérification des types et build. Aucun test automatisé
docker compose build viewer

# Viewer : essai isolé. Choisir un port libre
docker compose run --rm --no-deps -p 3001:3000 viewer
```

Dans un worktree de tâche, ne pas utiliser `docker compose up viewer` : il prend le port 3000 et démarre le scheduler, qui accède au socket Docker et peut lancer un crawl. `up` est réservé à l'intégrateur.

| Changement | Nécessaire |
|---|---|
| `viewer/src/` | `docker compose build viewer`, puis relancer |
| `viewer/public/` | Recharger la page (monté en volume) |
| `matcher/*.py` | Rien (monté en volume, y compris dans le viewer) |
| `matcher/requirements.txt` | `docker compose build matcher job-parser eval`. Le viewer exécute aussi le matcher : ses paquets Python sont listés à part dans `viewer/Dockerfile` |
| `crawler/` | `docker compose build crawler` |
| `scheduler/` | `docker compose build scheduler` |

## Interdits

- Ne jamais modifier `matcher/career-ops/` (`_profile.md`, `profile.yml`, `cv.md`, `portals.yml`), ni le commiter. La logique de scoring va dans le code Python du matcher.
- Ne jamais commiter `.env`, une base SQLite ou un fichier `sources/*.json` hors `.sample.json`.

## Pièges

- **Mode d'analyse** : seul `claude-ensemble` (valeur par défaut) lance `ensemble_runner.py`. Toute autre valeur, y compris `ensemble`, lance sans erreur le modèle seul (`job_fit_analyzer.py`). Malgré leur nom, ces modes n'appellent pas Claude.
- **Pre-scoring checks** : ils existent en deux versions différentes, dans `build_system_prompt()` (`job_fit_analyzer.py`) et `_PRE_SCORING_CHECKS` (`ensemble_runner.py`). Pour toute modification, vérifier les deux.
- **Fichiers `matcher/*_codex.py`** : ancien pipeline parallèle, que ni le viewer ni Compose n'appellent. Ne pas les modifier par erreur à la place des fichiers principaux.
- **Analyses** : stockées dans la table SQLite `job_analyses`, clé `provider|source_key|job_id` plus pipeline. `job-analysis-cache.json` ne sert qu'à la migration initiale.
- **`source_key` Workday** : contient des `/`. Passer les identifiants d'offre en query params, jamais dans le chemin.
- **Discord** : une URL malformée fait rejeter tout le message (400). `companyWebsite()` renvoie déjà `https://…` ; ne renseigner `url` que si elle commence par `http://` ou `https://`.
- **Fonctions sans effet visible** : lire `docs/fonctions-en-arriere-plan.md` avant de conclure qu'une fonction manque ou ne sert pas.
- **iCIMS** : le sitemap ne donne que des liens. Après un crawl iCIMS sans `--sample`, `icims-details.ts` lit les annonces sans lieu qui correspondent aux titres de Fantastic.jobs. Le crawl suivant conserve ces données et celles du viewer.
- **Modèles LLM** : `matcher/models.json` est la seule source (matcher et viewer). Ne jamais coder un nom de modèle ailleurs. Le catalogue NVIDIA liste des modèles qu'on ne peut pas appeler : seul un vrai appel fait foi. Lire `docs/llm-models.md` avant d'en changer.

## Façon de travailler

- Énoncer ses hypothèses. Si une ambiguïté change le résultat, demander avant de coder.
- Écrire le minimum de code qui répond à la demande, sans option ni abstraction spéculative.
- Ne toucher que le nécessaire et suivre le style existant. Signaler le code mort, ne pas le supprimer.
- Pour un bug, le reproduire par un test quand c'est possible, puis le corriger.
