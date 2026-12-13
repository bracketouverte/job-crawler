# Modèles LLM

API : `https://integrate.api.nvidia.com/v1/chat/completions` (compatible OpenAI).

`matcher/models.json` est la seule source des modèles utilisés. `pool` est classé du préféré au dernier secours : les `scorers` premiers notent, le premier synthétise. `NVIDIA_MODEL`, `NVIDIA_ENSEMBLE_SCORERS` et `NVIDIA_ENSEMBLE_SYNTHESIZER` permettent de le remplacer.

## Guardrail

- **Modèle retiré** (404, 410, `DEGRADED`) ou trop lent : remplacé aussitôt par le suivant du pool, sans nouvel essai.
- **Réponse tronquée ou incomplète** : refusée, jamais convertie en score.
- **Moins de `min_scorers` réponses** : l'analyse échoue au lieu de produire un score peu fiable.
- **Contrôle quotidien** par un vrai appel à chaque modèle (toutes les heures si le scoring est bloqué). Résultat dans `GET /api/model-health`.
- **Pas assez de modèles** : les analyses automatiques s'arrêtent, et reprennent seules au retour des modèles.
- **Alerte Discord** : modèle retiré, scoring arrêté ou repris, nouveau modèle au catalogue.
- Chaque analyse enregistre les modèles qui l'ont produite (`analysis.models`).

Un nouveau modèle n'est jamais adopté automatiquement : les scores changeraient sans prévenir. Le mesurer, puis l'ajouter à `models.json`.

## Essai du 2026-12-13

8 anciennes annonces, prompt réel de l'ensemble (environ 16 000 tokens), délai de 180 s.

| Modèle | Réponses complètes | Temps médian | Décision |
|---|---|---|---|
| `thinkingmachines/inkling-2-mini` | 8/8 | 19 s | Pool |
| `nvidia/nemotron-3.5-super-vl-120b-a12b` | 7/8 | 73 s | Pool |
| `poolside/laguna-xs-2.1` | 7/8 | 25 s | Pool, un peu généreux |
| `nvidia/nemotron-3-ultra-550b-a55b` | 6/8 | 153 s | Secours, dépasse parfois le délai |
| `minimaxai/minimax-m3.1-flash` | 6/8 | 132 s | Secours, dépasse parfois le délai |
| `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` | 8/8 | 36 s | Dernier secours, trop généreux |
| `stepfun-ai/step-5-preview` | 3/8 | 170 s | Écarté : délai dépassé |
| `nvidia/ising-calibration-1.5-31b` | 3/8 | 40 s | Écarté : JSON invalide |
| `nvidia/nemotron-3.5-lightning-30b-a3b` | 0/3 | 170 s | Écarté : réponses tronquées |
| `mistral-large-4`, `glm-5.3-flash`, `kimi-k3.1-pro`, `inkling-2-small` | 0/3 | | Écartés : délai dépassé ou surcharge |

Listés au catalogue mais refusés à notre compte : `gemma-3-12b-it`, `gemma-3-4b-it`, `cosmos-reason2-8b`, `pplx-decider-v1.3`, `starcoder2-15b`, `nemotron-3.5-bolt-e4b`.

Morts : `llama-4-maverick`, `kimi-k2.6`, `kimi-k2-instruct`, `llama-3.3-nemotron-super-49b-v1.5`, `deepseek-v3.2`. Les anciens scripts `benchmark*.py` les citent encore.
