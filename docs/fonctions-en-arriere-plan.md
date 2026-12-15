# Fonctions sans effet visible

Ce que le code fait sans que le viewer le montre. Les numéros US renvoient au backlog de la V1. État vérifié le 2026-12-13.

## Actives

| Fonction | Effet | Où | À savoir |
|---|---|---|---|
| Filtre de lieu sans LLM | Une offre dont chaque lieu se lit en entier comme un pays étranger reçoit 1,0 sans appeler de modèle | `foreign_location()` dans `matcher/matching_intelligence.py`, appelée par `ensemble_runner.py` | Compare le lieu du catalogue, celui de l'annonce et les pays d'où l'on peut postuler. Un mot inconnu ou un désaccord suffit pour laisser décider les modèles. Pays de résidence lu dans `location.country` du profil, sans lui le filtre ne fait rien. Ne s'applique pas au modèle seul (`job_fit_analyzer.py`) |
| Entreprises disparues (US-10) | Un site qui répond 404 ou 410 n'est plus interrogé pendant 3 à 10 jours | `crawler/src/dead-slugs.ts`, fichiers `dead_slugs_<provider>.json` | Une entreprise absente du catalogue peut être en pause : regarder ces fichiers d'abord |
| Offres Workday par Fantastic.jobs (provisoire) | Avant chaque crawl, ajoute des offres de product manager, owner ou builder : remote aux États-Unis tous les 3,5 jours, Floride tous les 15 jours | `crawler/src/fantastic-jobs.ts`, fichier `fantastic-jobs.json` (dates du dernier passage) | Ne fait rien sans `APIFY_TOKEN`, ni avec `--sample`. 200 offres au plus et 0,40 $ par recherche, arrêt au plafond mensuel du compte Apify (5 $ avec le plan gratuit). L'annonce est enregistrée avec l'offre. Une offre que ni ce service ni notre crawl n'ont revue depuis 30 jours est retirée |
| Détails des offres iCIMS | Après un crawl iCIMS sans `--sample`, lit le lieu, le télétravail, le contrat, le salaire et la date de publication dans les annonces | `crawler/src/icims-details.ts` | Uniquement les offres sans lieu qui correspondent aux mêmes titres que Fantastic.jobs. Au plus 300 annonces par passage, une à la fois, avec une pause de 250 à 500 ms. Arrêt après trois refus consécutifs (403 ou 429) |
| Espacement des requêtes (US-12) | Pause aléatoire et navigateur simulé variable | `crawler/src/http.ts`, `runner.ts` | Pause seulement pour les fournisseurs lus en HTML. Effet jamais mesuré |
| Coordonnées des offres (US-07) | Ajoute latitude et longitude à partir du lieu, hors ligne | `crawler/src/geo.ts`, colonnes `lat` et `lon` | Environ 20 % des offres. Renvoyées par l'API, mais aucun filtre ni écran ne les utilise |
| Relevé du nombre d'offres (US-14) | Ajoute une ligne à `trends.jsonl` après chaque crawl | `crawler/src/trend-log.ts`, `GET /api/trends` | Aucun écran. Écrit seulement si le crawl va au bout : un crawl interrompu ne laisse pas de relevé |
| Qualité des champs (US-11) | Mesure le remplissage de chaque champ | `crawler/field_quality.py` | Script à lancer à la main |

## Retirées

- **Présélection par similarité (US-01, US-08)** : comparait le titre de l'offre aux rôles cibles et gardait les 30 plus proches. Elle ne tournait pas dans le conteneur du viewer. Sur 36 annonces de référence, elle distinguait à peine mieux que le hasard les bonnes des mauvaises (AUC 0,59).
- **Annonce au format JSON-LD (US-09)** : désactivée par défaut, sans gain mesuré en V1, et elle coupait l'annonce à 1 000 caractères.
